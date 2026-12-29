// The Devices panel: Home Assistant lights and plugs, and the menu shown in dark mode
// (CONTRACT.md "Devices panel"). Placeholder: replaced by the panel slice.
var Devices = (function () {
  return {
    demo: false,
    isOpen: function () { return false; },
    open: function () {},
    close: function () {},
    key: function () {}
  };
})();
if (typeof module !== "undefined") module.exports = Devices;
