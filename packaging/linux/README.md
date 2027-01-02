# WorkFort for Linux

Needs WebKitGTK 4.1, GTK 3, bubblewrap, xdg-dbus-proxy and the GStreamer plugins "base", "good" and "libav". On Ubuntu 24.04:

    sudo apt install libwebkit2gtk-4.1-0 bubblewrap xdg-dbus-proxy gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-libav

Install to /usr/local:

    sudo ./install.sh

This also installs an AppArmor profile where the system uses AppArmor. Ubuntu needs it: without it WebKit can't start its sandbox. Don't switch `kernel.apparmor_restrict_unprivileged_userns` off instead.

To let a Fort manage this computer (Settings > Forts > This computer), the app needs polkit, which desktops have. `workfort-device` in here is the service for that, and off until then.

Start in the background at login: `systemctl --user enable --now workfort`
