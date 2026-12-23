// SPDX-License-Identifier: Apache-2.0
//
// WebKitGTK web process extension: leaves a trace when the web process aborts
// (#scope#1648, docs/desktop/linux-webkit-caret-crash.md).
//
// WebKit's release checks call abort() without printing anything, and an app
// started from the desktop often has a stderr nobody keeps. So, in each web
// process and before any page exists, this extension
//
//   1. connects stderr to the systemd journal (identifier "workfort-web"),
//      unless stderr is a terminal or already goes to the journal; and
//   2. on SIGABRT writes a stack (module + offset) to stderr, then lets the
//      signal take its default action, so a core dump is still made.
//
// Page content is never logged. WORKFORT_WEB_STDERR=inherit skips step 1.
// Without a journal, stderr stays as it was.
//
// Linked against nothing but libc; see build.rs and src/webkit_extension.rs.

#define _GNU_SOURCE
#include <execinfo.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define JOURNAL_STREAM_SOCKET "/run/systemd/journal/stdout"
#define MAX_FRAMES 48

// systemd sets JOURNAL_STREAM=<device>:<inode> of the journal stream it gave
// a service; it only holds while fd 2 is still that stream.
static int stderr_is_journal(void)
{
    const char *stream = getenv("JOURNAL_STREAM");
    unsigned long long dev, ino;
    struct stat st;
    return stream && sscanf(stream, "%llu:%llu", &dev, &ino) == 2 && fstat(STDERR_FILENO, &st) == 0
        && st.st_dev == dev && st.st_ino == ino;
}

static void stderr_to_journal(void)
{
    // Identifier, unit, default priority (info), "<N>" line prefixes on, and
    // no copies to syslog, kmsg or the console.
    static const char header[] = "workfort-web\n\n6\n1\n0\n0\n0\n";
    const char *mode = getenv("WORKFORT_WEB_STDERR");
    const char *path = getenv("WORKFORT_JOURNAL_STREAM_SOCKET"); // tests
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    int fd;

    if ((mode && strcmp(mode, "inherit") == 0) || isatty(STDERR_FILENO) || stderr_is_journal())
        return;
    if (!path)
        path = JOURNAL_STREAM_SOCKET;
    if (strlen(path) >= sizeof(addr.sun_path))
        return;
    strcpy(addr.sun_path, path);

    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return;
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0
        && send(fd, header, sizeof(header) - 1, MSG_NOSIGNAL) == (ssize_t)(sizeof(header) - 1))
        dup2(fd, STDERR_FILENO);
    if (fd != STDERR_FILENO)
        close(fd);
}

static void on_abort(int sig)
{
    static const char msg[] = "<3>WorkFort web process aborted (SIGABRT); stack:\n";
    void *frames[MAX_FRAMES];

    if (write(STDERR_FILENO, msg, sizeof(msg) - 1) > 0)
        backtrace_symbols_fd(frames, backtrace(frames, MAX_FRAMES), STDERR_FILENO);
    // SA_RESETHAND put the default action back: this one is delivered when
    // the handler returns, and ends the process with a core dump.
    raise(sig);
}

// WebKitGTK (4.1 API) calls this once per web process, on its main thread,
// before it creates any page. The argument is a WebKitWebExtension*, unused.
__attribute__((visibility("default"))) void webkit_web_extension_initialize(void *extension)
{
    struct sigaction old, action = { .sa_handler = on_abort, .sa_flags = SA_RESETHAND };
    void *frame[1];

    (void)extension;
    stderr_to_journal();
    // The first call loads libgcc, which isn't safe in a signal handler.
    backtrace(frame, 1);
    sigemptyset(&action.sa_mask);
    // Never replace a handler WebKit installed itself.
    if (sigaction(SIGABRT, NULL, &old) == 0 && old.sa_handler == SIG_DFL)
        sigaction(SIGABRT, &action, NULL);
}
