import json
import subprocess
import sys

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

KINDS = {"push button": "button", "button": "button", "toggle button": "button", "entry": "field", "text": "field"}
KEYS = {"enter": "Return", "paste": "ctrl+v"}


def seen(node, out):
    try:
        role = node.get_role_name()
        text = node.get_text_iface()
        value = Atspi.Text.get_text(text, 0, Atspi.Text.get_character_count(text)) if text else ""
        name = node.get_name() or ("" if role in KINDS else value)
        if role in KINDS or name:
            at = node.get_component_iface()
            box = at.get_extents(Atspi.CoordType.SCREEN) if at else None
            if box and box.width > 0:
                on = node.get_state_set().contains(Atspi.StateType.PRESSED)
                out.append({"kind": KINDS.get(role, "other"), "name": name, "value": value, "on": on, "x": box.x, "y": box.y, "w": box.width, "h": box.height})
        children = [node.get_child_at_index(i) for i in range(node.get_child_count())]
    except Exception:
        return
    for child in children:
        if child:
            seen(child, out)


def look():
    Atspi.Accessible.clear_cache(Atspi.get_desktop(0))
    out = []
    desk = Atspi.get_desktop(0)
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        if app and app.get_name() == "channels-desktop":
            seen(app, out)
    return out


def xdo(*args):
    subprocess.run(["xdotool", *args], check=True)


for line in sys.stdin:
    ask = json.loads(line)
    do = ask["do"]
    said = None
    if do == "look":
        said = look()
    elif do == "click":
        xdo("mousemove", str(ask["x"]), str(ask["y"]), "click", "1")
    elif do == "type":
        xdo("type", "--delay", "40", ask["text"])
    elif do == "key":
        xdo("key", KEYS[ask["key"]])
    elif do == "copy":
        subprocess.Popen(["xclip", "-selection", "clipboard", "-t", "image/png", "-i", ask["file"]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif do == "shot":
        subprocess.run(["import", "-window", "root", ask["file"]], check=False)
    print(json.dumps({"ok": said}), flush=True)
