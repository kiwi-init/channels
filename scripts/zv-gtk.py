import gi, os, sys
gi.require_version("Gtk","3.0"); gi.require_version("WebKit2","4.1")
from gi.repository import Gtk, WebKit2, Gio, GLib
d=os.path.expanduser("~/.local/share/com.kiwiinit.channels/stable/WebKit/Partitions/default")
c=WebKit2.WebContext.new_with_website_data_manager(WebKit2.WebsiteDataManager(base_data_directory=d, base_cache_directory="/tmp/zv-cache"))
c.register_uri_scheme("views", lambda r: r.finish(Gio.MemoryInputStream.new_from_data(b"<html></html>",None),-1,"text/html"))
w=WebKit2.WebView.new_with_context(c); win=Gtk.Window(); win.add(w); win.show_all()
JS="""(async()=>{localStorage.setItem('kiwi:drafts',JSON.stringify({a:'olá 日本'}));const db=await new Promise((ok,no)=>{const r=indexedDB.open('kiwi-drafts',1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});await new Promise(ok=>{const x=db.transaction('files','readwrite');x.objectStore('files').put({at:9,files:[{name:'big.png',mime:'image/png',data:'A'.repeat(3000000)}]},'room:big');x.oncomplete=ok});document.title='done'})()"""
w.connect("load-changed", lambda v,e: e==WebKit2.LoadEvent.FINISHED and v.evaluate_javascript(JS,-1,None,None,None,None,None))
w.connect("notify::title", lambda *a: GLib.timeout_add(2000, Gtk.main_quit))
w.load_uri("views://internal/index.html"); GLib.timeout_add(20000, lambda: (print("timeout"), Gtk.main_quit())); Gtk.main(); print("gtk seeded", WebKit2.get_major_version(), WebKit2.get_minor_version())
