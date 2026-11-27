/*
 * flip it: Live receive scene. Polls the fixed inbox (see PROTOCOL.md). When a
 * job arrives it is HELD: the Flipper shows "Received <barcode>" and only
 * flashes the tag when the user presses OK. Back discards the held image.
 */

#include "../tagtinker_app.h"
#include <gui/modules/popup.h>

#define LIVE_INBOX_DIR   APP_DATA_PATH("inbox")
#define LIVE_JOB_PATH    APP_DATA_PATH("inbox/job.txt")
#define LIVE_IMAGE_PATH  APP_DATA_PATH("inbox/image.bmp")
#define LIVE_POLL_TICKS  5U /* scene tick is 50 ms -> poll every 250 ms */

#define LIVE_EVENT_FLIP    0xF11B0001U
#define LIVE_EVENT_DISCARD 0xF11B0002U

static void live_show(TagTinkerApp* app, const char* header, const char* text);

/* The IR signal is bit-banged with microsecond timing. An active Bluetooth
 * link (the phone is connected while we receive) disturbs it, so the tag
 * ignores the flip. Drop the radio before every flip; it is restored when the
 * Live receive screen is shown again. */
static void live_radio_off(TagTinkerApp* app) {
    bt_disconnect(app->bt);
    furi_delay_ms(400);
}
static uint8_t live_tick_count = 0;
static bool live_armed = false;  /* a new job is held, waiting for the OK press */
static bool live_replay = false; /* showing "flipped" with a flip-again button */
static bool live_have_last = false;
static TagTinkerImageTxJob live_last_job; /* last flashed job, for flip again */

static void live_button_cb(GuiButtonType type, InputType input_type, void* ctx) {
    TagTinkerApp* app = ctx;
    if(input_type != InputTypeShort) return;
    if(type == GuiButtonTypeCenter) {
        view_dispatcher_send_custom_event(app->view_dispatcher, LIVE_EVENT_FLIP);
    } else if(type == GuiButtonTypeLeft) {
        view_dispatcher_send_custom_event(app->view_dispatcher, LIVE_EVENT_DISCARD);
    }
}

static void live_show_armed(TagTinkerApp* app) {
    widget_reset(app->widget);
    widget_add_string_element(
        app->widget, 64, 4, AlignCenter, AlignTop, FontPrimary, "Image received");
    widget_add_string_element(
        app->widget, 64, 22, AlignCenter, AlignTop, FontSecondary, app->live_last_barcode);
    widget_add_string_element(
        app->widget, 64, 36, AlignCenter, AlignTop, FontSecondary, "Aim at tag, press OK");
    widget_add_button_element(app->widget, GuiButtonTypeLeft, "Discard", live_button_cb, app);
    widget_add_button_element(app->widget, GuiButtonTypeCenter, "Flip", live_button_cb, app);
    view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewWidget);
    live_armed = true;
    live_replay = false;
}

/* After a flip: show the result and let the user flip the same image again. */
static void live_show_replay(TagTinkerApp* app) {
    widget_reset(app->widget);
    widget_add_string_element(
        app->widget,
        64,
        4,
        AlignCenter,
        AlignTop,
        FontPrimary,
        app->live_last_ok ? "Flipped!" : "Send failed");
    widget_add_string_element(
        app->widget, 64, 22, AlignCenter, AlignTop, FontSecondary, app->live_last_barcode);
    widget_add_string_element(
        app->widget, 64, 36, AlignCenter, AlignTop, FontSecondary, "OK = flip again");
    widget_add_button_element(app->widget, GuiButtonTypeLeft, "Done", live_button_cb, app);
    widget_add_button_element(app->widget, GuiButtonTypeCenter, "Again", live_button_cb, app);
    view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewWidget);
    live_replay = true;
    live_armed = false;
}

static void live_done(TagTinkerApp* app) {
    live_replay = false;
    live_have_last = false;
    app->live_last_valid = false;
    widget_reset(app->widget);
    live_show(app, "Live receive", "Waiting for image...\nBack = exit");
    view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewPopup);
}

static void live_discard(TagTinkerApp* app) {
    Storage* storage = furi_record_open(RECORD_STORAGE);
    storage_common_remove(storage, LIVE_IMAGE_PATH);
    furi_record_close(RECORD_STORAGE);
    live_armed = false;
    app->live_last_valid = false;
    widget_reset(app->widget);
    live_show(app, "Live receive", "Discarded.\nWaiting for image...");
    view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewPopup);
}

static void live_show(TagTinkerApp* app, const char* header, const char* text) {
    popup_reset(app->popup);
    popup_set_header(app->popup, header, 64, 8, AlignCenter, AlignTop);
    popup_set_text(app->popup, text, 64, 30, AlignCenter, AlignTop);
}

static void live_show_idle(TagTinkerApp* app) {
    static char line[48];
    if(app->live_last_valid) {
        snprintf(
            line,
            sizeof(line),
            "%s %s",
            app->live_last_ok ? "Flashed" : "Error:",
            app->live_last_barcode);
        live_show(app, "Live receive", line);
    } else {
        live_show(app, "Live receive", "Waiting for image...\nBack = exit");
    }
}

void tagtinker_scene_live_receive_on_enter(void* context) {
    TagTinkerApp* app = context;
    app->live_mode = false;
    live_armed = false;
    live_replay = false;
    live_tick_count = 0;

    /* Bring Bluetooth back (advertising) so the phone can connect / reconnect. */
    bt_profile_restore_default(app->bt);

    Storage* storage = furi_record_open(RECORD_STORAGE);
    storage_common_mkdir(storage, APP_DATA_PATH(""));
    storage_common_mkdir(storage, LIVE_INBOX_DIR);
    furi_record_close(RECORD_STORAGE);

    if(live_have_last && app->live_last_valid) {
        live_show_replay(app); /* just flipped: offer "flip again" */
    } else {
        live_show_idle(app);
        view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewPopup);
    }
}

bool tagtinker_scene_live_receive_on_event(void* context, SceneManagerEvent event) {
    TagTinkerApp* app = context;

    if(event.type == SceneManagerEventTypeCustom) {
        if(event.event == LIVE_EVENT_FLIP && live_armed) {
            live_armed = false;
            /* Keep a copy so it shows up under Saved tags -> Saved images. */
            {
                char dst[96];
                snprintf(
                    dst, sizeof(dst), APP_DATA_PATH("dropped/live_%s.bmp"), app->live_last_barcode);
                Storage* storage = furi_record_open(RECORD_STORAGE);
                storage_common_mkdir(storage, APP_DATA_PATH("dropped"));
                storage_common_copy(storage, LIVE_IMAGE_PATH, dst);
                furi_record_close(RECORD_STORAGE);
            }
            /* Remember the job, pointing at the saved copy, so it can be flipped again. */
            memcpy(&live_last_job, &app->image_tx_job, sizeof(live_last_job));
            {
                char dst2[96];
                snprintf(
                    dst2, sizeof(dst2), APP_DATA_PATH("dropped/live_%s.bmp"), app->live_last_barcode);
                strncpy(live_last_job.image_path, dst2, TAGTINKER_IMAGE_PATH_LEN);
                live_last_job.image_path[TAGTINKER_IMAGE_PATH_LEN] = '\0';
            }
            live_have_last = true;
            app->live_mode = true;
            live_radio_off(app);
            scene_manager_next_scene(app->scene_manager, TagTinkerSceneTransmit);
            return true;
        }
        if(event.event == LIVE_EVENT_FLIP && live_replay && live_have_last) {
            /* Flip again: same image, same tag, straight away. */
            live_replay = false;
            memcpy(&app->image_tx_job, &live_last_job, sizeof(live_last_job));
            app->tx_spam = false;
            app->live_mode = true;
            live_radio_off(app);
            scene_manager_next_scene(app->scene_manager, TagTinkerSceneTransmit);
            return true;
        }
        if(event.event == LIVE_EVENT_DISCARD && live_armed) {
            live_discard(app);
            return true;
        }
        if(event.event == LIVE_EVENT_DISCARD && live_replay) {
            live_done(app);
            return true;
        }
        return false;
    }

    if(event.type == SceneManagerEventTypeBack) {
        if(live_armed) { /* Back while a job is held = discard it, stay here */
            live_discard(app);
            return true;
        }
        if(live_replay) { /* Back on the flip-again screen = Done, stay here */
            live_done(app);
            return true;
        }
        live_have_last = false;
        app->live_last_valid = false;
        app->live_mode = false;
        return false; /* default: pop back to the main menu */
    }
    if(event.type != SceneManagerEventTypeTick) return false;
    if(++live_tick_count < LIVE_POLL_TICKS) return true;
    live_tick_count = 0;

    Storage* storage = furi_record_open(RECORD_STORAGE);
    FileInfo info;
    bool have_job = storage_common_stat(storage, LIVE_JOB_PATH, &info) == FSE_OK;
    bool have_img = have_job && storage_common_stat(storage, LIVE_IMAGE_PATH, &info) == FSE_OK;
    furi_record_close(RECORD_STORAGE);
    if(!have_job) return true;

    if(!have_img) {
        /* job.txt without image.bmp is a malformed push: drop it. */
        storage = furi_record_open(RECORD_STORAGE);
        storage_common_remove(storage, LIVE_JOB_PATH);
        furi_record_close(RECORD_STORAGE);
        app->live_last_valid = true;
        app->live_last_ok = false;
        snprintf(app->live_last_barcode, sizeof(app->live_last_barcode), "no image");
        live_show_idle(app);
        return true;
    }

    if(tagtinker_consume_job_file(app, LIVE_JOB_PATH)) {
        /* Hold it: do NOT transmit until the user presses OK on the Flipper. */
        notification_message(app->notifications, &sequence_single_vibro);
        live_show_armed(app);
    } else {
        storage = furi_record_open(RECORD_STORAGE);
        storage_common_remove(storage, LIVE_IMAGE_PATH);
        furi_record_close(RECORD_STORAGE);
        app->live_last_valid = true;
        app->live_last_ok = false;
        snprintf(app->live_last_barcode, sizeof(app->live_last_barcode), "bad job");
        live_show_idle(app);
    }
    return true;
}

void tagtinker_scene_live_receive_on_exit(void* context) {
    TagTinkerApp* app = context;
    live_armed = false;
    live_replay = false;
    widget_reset(app->widget);
    popup_reset(app->popup);
}
