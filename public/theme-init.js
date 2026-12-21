(function () {
  var pref = "system";
  try {
    pref = window.localStorage.getItem("unbound-heat-theme") || "system";
  } catch {}
  var isLight =
    pref === "light" ||
    (pref === "system" && window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.dataset.theme = isLight ? "light" : "dark";
  document.documentElement.dataset.themePref = pref;
  var meta = document.getElementById("metaThemeColor");
  if (meta) meta.setAttribute("content", isLight ? "#f3f6fb" : "#090c12");
})();
