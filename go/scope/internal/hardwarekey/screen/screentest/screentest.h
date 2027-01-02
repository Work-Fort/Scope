// SPDX-License-Identifier: Apache-2.0

enum { IS_OPEN, SHOWS, IS_ENABLED, CLICK, TYPE_PIN, CHOOSE, CLOSE_WINDOW, SAVE, IS_WORKING };

int hkt_do(const char *window, int what, const char *text, int number); // waits for the main thread
int hkt_run(void);                                                      // the main loop; 0 if there is no display
void hkt_quit(void);
