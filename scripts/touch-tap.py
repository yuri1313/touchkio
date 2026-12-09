#!/usr/bin/env python3
"""Inject a single multitouch tap into a touchscreen evdev node (needs write access, e.g. the 'input' group).

Usage: touch-tap.py [device] [x] [y]   (raw panel coordinates, default: Goodix at 450,1150)

The default point lands on empty space for both possible landscape rotations of the 720x1280 Touch Display 2.
"""
import os
import struct
import sys
import time

EV_SYN, EV_KEY, EV_ABS = 0x00, 0x01, 0x03
BTN_TOUCH = 0x14A
ABS_X, ABS_Y = 0x00, 0x01
ABS_MT_SLOT, ABS_MT_POSITION_X, ABS_MT_POSITION_Y, ABS_MT_TRACKING_ID = 0x2F, 0x35, 0x36, 0x39


def find_device():
    for name in sorted(os.listdir("/sys/class/input")):
        try:
            with open(f"/sys/class/input/{name}/device/name") as f:
                if "touch" in f.read().lower() and name.startswith("event"):
                    return f"/dev/input/{name}"
        except OSError:
            pass
    return "/dev/input/event5"


def main():
    device = sys.argv[1] if len(sys.argv) > 1 else find_device()
    x = int(sys.argv[2]) if len(sys.argv) > 2 else 450
    y = int(sys.argv[3]) if len(sys.argv) > 3 else 1150
    tracking = int(time.time()) % 60000

    def ev(fd, etype, code, value):
        os.write(fd, struct.pack("qqHHi", 0, 0, etype, code, value))

    fd = os.open(device, os.O_WRONLY)
    try:
        ev(fd, EV_ABS, ABS_MT_SLOT, 0)
        ev(fd, EV_ABS, ABS_MT_TRACKING_ID, tracking)
        ev(fd, EV_ABS, ABS_MT_POSITION_X, x)
        ev(fd, EV_ABS, ABS_MT_POSITION_Y, y)
        ev(fd, EV_KEY, BTN_TOUCH, 1)
        ev(fd, EV_ABS, ABS_X, x)
        ev(fd, EV_ABS, ABS_Y, y)
        ev(fd, EV_SYN, 0, 0)
        time.sleep(0.08)
        ev(fd, EV_ABS, ABS_MT_SLOT, 0)
        ev(fd, EV_ABS, ABS_MT_TRACKING_ID, -1)
        ev(fd, EV_KEY, BTN_TOUCH, 0)
        ev(fd, EV_SYN, 0, 0)
    finally:
        os.close(fd)
    print(f"tap {device} {x},{y}")


if __name__ == "__main__":
    main()
