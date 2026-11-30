#include <stddef.h>
#include <stdint.h>
#define GHOSTTY_STATIC
#include <ghostty/vt.h>

__attribute__((visibility("default"))) GhosttyResult kiwi_vt_scroll(GhosttyTerminal terminal, int32_t tag, int64_t value) {
  GhosttyTerminalScrollViewport behavior = {0};
  behavior.tag = (GhosttyTerminalScrollViewportTag)tag;
  behavior.value.delta = (intptr_t)value;
  return ghostty_terminal_scroll_viewport(terminal, behavior);
}

__attribute__((visibility("default"))) GhosttyResult kiwi_vt_key_text(GhosttyKeyEvent event, const uint8_t* text, size_t len) {
  GhosttyString utf8 = {.ptr = text, .len = len};
  return ghostty_key_event_set_utf8(event, utf8);
}

__attribute__((visibility("default"))) GhosttyResult kiwi_vt_mouse_position(GhosttyMouseEvent event, float x, float y) {
  GhosttyMousePosition at = {.x = x, .y = y};
  return ghostty_mouse_event_set_position(event, at);
}

__attribute__((visibility("default"))) uint32_t kiwi_vt_abi(void) {
  return 2;
}
