if ("serviceWorker" in navigator && location.protocol === "https:") {
  var reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", function () {
    if (reloaded) return; reloaded = true;
    // A new build took over: load it once, immediately.
    location.reload();
  });
  window.addEventListener("load", function () {
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(function (reg) {
      if (reg.waiting) reg.waiting.postMessage("skipWaiting");
      reg.addEventListener("updatefound", function () {
        var sw = reg.installing;
        if (sw) sw.addEventListener("statechange", function () {
          if (sw.state === "installed" && navigator.serviceWorker.controller) sw.postMessage("skipWaiting");
        });
      });
      reg.update().catch(function () {});
    }).catch(function () {});
  });
}
