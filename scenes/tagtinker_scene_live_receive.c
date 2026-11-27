/*
 * flip it: Live receive scene. Polls the fixed inbox (see PROTOCOL.md) and
 * flashes a job as soon as the final-named trigger file appears.
 */

#include "../tagtinker_app.h"
#include <gui/modules/popup.h>

#define LIVE_INBOX_DIR   APP_DATA_PATH("inbox")
#define LIVE_JOB_PATH    APP_DATA_PATH("inbox/job.txt")
#define LIVE_IMAGE_PATH  APP_DATA_PATH("inbox/image.bmp")
#define LIVE_POLL_TICKS  5U /* scene tick is 50 ms -> poll every 250 ms */

static uint8_t live_tick_count = 0;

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
    live_tick_count = 0;

    Storage* storage = furi_record_open(RECORD_STORAGE);
    storage_common_mkdir(storage, APP_DATA_PATH(""));
    storage_common_mkdir(storage, LIVE_INBOX_DIR);
    furi_record_close(RECORD_STORAGE);

    live_show_idle(app);
    view_dispatcher_switch_to_view(app->view_dispatcher, TagTinkerViewPopup);
}

bool tagtinker_scene_live_receive_on_event(void* context, SceneManagerEvent event) {
    TagTinkerApp* app = context;

    if(event.type == SceneManagerEventTypeBack) {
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
        app->live_mode = true;
        scene_manager_next_scene(app->scene_manager, TagTinkerSceneTransmit);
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
    popup_reset(app->popup);
}
