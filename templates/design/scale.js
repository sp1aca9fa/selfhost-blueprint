/* Design base: size by the monitor, not the window (from the 6 Levels sample; docs/design.md). Pages are
   designed to fit a full HD screen, 1920x1080, and look the same, slightly bigger, on a 4K at Windows 100%.
   The browser cannot see physical size at 100% scaling (devicePixelRatio is 1 on both monitors), but
   screen.width tells the monitor apart: 3840 on the 4K, 1920 on full HD. So the page zooms by
   screen.width / 1920 (2x on the 4K at 100%; 1.33x on a 2560 monitor at 100%; 1x on full HD, and 1x
   on a 4K set to 200% in Windows, where screen.width is already 1920). A half window on the 4K then
   lays out like a half window on full HD.
   Sets on <html>: style.zoom, data-zoom, and --app-w / --app-h, the usable size in layout px (use
   these, not 100vw / 100vh, which ignore the zoom). ?zoom=1 turns it off (to compare). Load it first
   in <head>, before the tokens. */
(function () {
  var root = document.documentElement;
  var off = /[?&]zoom=1\b/.test(location.search);
  function factor() {
    if (off) return 1;
    var w = (window.screen && screen.width) || 1920;
    if (w >= 3200) return 2;
    if (w >= 2400) return w / 1920;
    return 1;
  }
  function apply() {
    var z = factor();
    root.style.zoom = z === 1 ? "" : String(z);
    root.setAttribute("data-zoom", String(Math.round(z * 100) / 100));
    root.style.setProperty("--app-w", Math.floor(window.innerWidth / z) + "px");
    root.style.setProperty("--app-h", Math.floor(window.innerHeight / z) + "px");
  }
  apply();
  // Moving the window to another monitor changes screen.width; Chrome fires resize then.
  window.addEventListener("resize", apply);
})();
