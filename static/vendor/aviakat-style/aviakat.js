/* aviakat-style 2.0.8 — progressive enhancement for aviakat.css. Zero dependencies. */
(function () {
  "use strict";

  var doc = document;
  doc.documentElement.classList.add("avi-js");

  function closest(el, sel) {
    while (el && el.nodeType === 1) {
      if (el.matches(sel)) return el;
      el = el.parentElement;
    }
    return null;
  }
  function all(sel, ctx) {
    return Array.prototype.slice.call((ctx || doc).querySelectorAll(sel));
  }
  function setExpanded(el, on) {
    if (el) el.setAttribute("aria-expanded", on ? "true" : "false");
  }

  /* 1. Tabs: buttons + aria-selected, nested groups independent. */
  function ownTabs(group) {
    return all(".avi-tab[data-tab]", group).filter(function (t) {
      return closest(t, ".avi-tabs") === group;
    });
  }
  function selectTab(group, tab, focus) {
    if (!group || !tab) return;
    var name = tab.getAttribute("data-tab");
    ownTabs(group).forEach(function (t) {
      var on = t === tab;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
    });
    Array.prototype.forEach.call(group.children, function (child) {
      if (!child.classList || !child.classList.contains("avi-tab-panel")) return;
      child.hidden = child.getAttribute("data-tab") !== name;
    });
    if (focus) tab.focus();
  }
  function initTabs() {
    all(".avi-tabs").forEach(function (group) {
      var tabs = ownTabs(group);
      if (!tabs.length) return;
      var current = tabs.filter(function (t) {
        return t.getAttribute("aria-selected") === "true";
      })[0] || tabs[0];
      selectTab(group, current, false);
    });
  }

  /* 2. Dropdown: outside click, Escape, item click, exclusive open. */
  function closeDropdown(d, refocus) {
    if (!d || !d.open) return;
    d.open = false;
    setExpanded(d.querySelector("summary"), false);
    if (refocus) {
      var s = d.querySelector("summary");
      if (s) s.focus();
    }
  }
  function openDropdowns() {
    return all("details.avi-dropdown[open]");
  }
  function closeOthers(d) {
    openDropdowns().forEach(function (other) {
      if (other !== d && !other.contains(d) && !d.contains(other)) closeDropdown(other, false);
    });
  }

  /* 3. Tooltip portal: single reusable node, clamped to the viewport. */
  var pop = null;
  var activeTipEl = null;
  var tipObserver = null;
  function tipNode() {
    if (!pop) {
      pop = doc.createElement("div");
      pop.className = "avi-tooltip-pop";
      pop.setAttribute("role", "tooltip");
      pop.hidden = true;
      doc.body.appendChild(pop);
    }
    return pop;
  }
  function observeTip(el) {
    if (typeof MutationObserver !== "function") return;
    if (!tipObserver) {
      tipObserver = new MutationObserver(function () {
        if (activeTipEl) showTip(activeTipEl);
      });
    } else {
      tipObserver.disconnect();
    }
    tipObserver.observe(el, { attributes: true, attributeFilter: ["data-tooltip"] });
  }
  function showTip(el) {
    var text = el.getAttribute("data-tooltip");
    if (!text) {
      hideTip();
      return;
    }
    if (activeTipEl !== el) {
      activeTipEl = el;
      observeTip(el);
    }
    var p = tipNode();
    p.textContent = text;
    p.hidden = false;
    var rect = el.getBoundingClientRect();
    var tip = p.getBoundingClientRect();
    var pad = 8;
    var top = rect.top - tip.height - pad;
    if (top < pad) top = rect.bottom + pad;
    top = Math.max(pad, Math.min(top, window.innerHeight - tip.height - pad));
    var left = rect.left + rect.width / 2 - tip.width / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - tip.width - pad));
    p.style.top = Math.round(top) + "px";
    p.style.left = Math.round(left) + "px";
  }
  function hideTip() {
    activeTipEl = null;
    if (tipObserver) tipObserver.disconnect();
    if (pop && !pop.hidden) {
      pop.hidden = true;
      pop.textContent = "";
    }
  }

  /* 4. Navbar burger and sidebar contents toggle. */
  function closeNavbar(bar) {
    if (!bar || !bar.classList.contains("is-open")) return;
    bar.classList.remove("is-open");
    setExpanded(bar.querySelector(".avi-navbar-toggle"), false);
  }
  function closeAside(aside) {
    if (!aside || !aside.classList.contains("is-open")) return;
    aside.classList.remove("is-open");
    setExpanded(aside.querySelector(".avi-sidebar-toggle"), false);
  }

  document.addEventListener("click", function (e) {
    var target = e.target;

    var burger = closest(target, ".avi-navbar-toggle");
    if (burger) {
      var bar = closest(burger, ".avi-navbar");
      var open = !bar.classList.contains("is-open");
      bar.classList.toggle("is-open", open);
      setExpanded(burger, open);
      return;
    }

    var sideBtn = closest(target, ".avi-sidebar-toggle");
    if (sideBtn) {
      var aside = closest(sideBtn, "aside") || sideBtn.parentElement;
      var shown = !aside.classList.contains("is-open");
      aside.classList.toggle("is-open", shown);
      setExpanded(sideBtn, shown);
      return;
    }

    var tab = closest(target, ".avi-tab[data-tab]");
    if (tab && tab.tagName === "BUTTON") {
      selectTab(closest(tab, ".avi-tabs"), tab, false);
      var collapsedBar = closest(tab, ".avi-navbar");
      if (collapsedBar) closeNavbar(collapsedBar);
      var collapsedAside = closest(tab, ".avi-sidebar-layout > aside");
      if (collapsedAside) closeAside(collapsedAside);
      return;
    }

    var dd = closest(target, "details.avi-dropdown");
    if (dd) {
      if (closest(target, ".avi-dropdown-menu a, .avi-dropdown-menu button")) {
        closeDropdown(dd, false);
      } else {
        closeOthers(dd);
      }
    } else {
      openDropdowns().forEach(function (o) {
        if (!o.contains(target)) closeDropdown(o, false);
      });
    }

    var navLink = closest(target, ".avi-navbar-collapse a");
    if (navLink) closeNavbar(closest(navLink, ".avi-navbar"));

    var sideLink = closest(target, ".avi-sidebar-layout > aside a");
    if (sideLink) closeAside(closest(sideLink, "aside"));

    all(".avi-navbar.is-open").forEach(function (b) {
      if (!b.contains(target)) closeNavbar(b);
    });
    all(".avi-sidebar-layout > aside.is-open").forEach(function (a) {
      if (!a.contains(target)) closeAside(a);
    });
  });

  document.addEventListener("toggle", function (e) {
    var d = e.target;
    if (!d.classList || !d.classList.contains("avi-dropdown")) return;
    setExpanded(d.querySelector("summary"), d.open);
    if (d.open) closeOthers(d);
  }, true);

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") {
      hideTip();
      openDropdowns().forEach(function (d) {
        closeDropdown(d, true);
      });
      all(".avi-navbar.is-open").forEach(closeNavbar);
      all(".avi-sidebar-layout > aside.is-open").forEach(closeAside);
      return;
    }

    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
    var tab = closest(e.target, ".avi-tab[data-tab]");
    if (!tab || tab.tagName !== "BUTTON") return;
    var group = closest(tab, ".avi-tabs");
    var tabs = ownTabs(group);
    if (tabs.length < 2) return;
    var i = tabs.indexOf(tab);
    var next =
      e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length] :
      e.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length] :
      e.key === "Home" ? tabs[0] : tabs[tabs.length - 1];
    e.preventDefault();
    selectTab(group, next, true);
  });

  document.addEventListener("mouseover", function (e) {
    var t = closest(e.target, ".avi-tooltip[data-tooltip]");
    if (t) showTip(t);
  });
  document.addEventListener("mouseout", function (e) {
    var t = closest(e.target, ".avi-tooltip[data-tooltip]");
    if (t && !t.contains(e.relatedTarget)) hideTip();
  });
  document.addEventListener("focusin", function (e) {
    var t = closest(e.target, ".avi-tooltip[data-tooltip]");
    if (t) showTip(t);
  });
  document.addEventListener("focusout", function (e) {
    if (closest(e.target, ".avi-tooltip[data-tooltip]")) hideTip();
  });
  window.addEventListener("scroll", hideTip, true);
  window.addEventListener("resize", hideTip, { passive: true });

  /* 5. .avi-navbar-float fallback where scroll-state containers are missing. */
  function initStuck() {
    var floats = all(".avi-navbar-float");
    if (!floats.length) return;
    if (window.CSS && CSS.supports && CSS.supports("container-type", "scroll-state")) return;
    var tick = function () {
      floats.forEach(function (f) {
        var r = f.getBoundingClientRect();
        f.classList.toggle("is-stuck", r.top <= 0.5 && r.bottom > 0);
      });
    };
    window.addEventListener("scroll", tick, { passive: true });
    window.addEventListener("resize", tick, { passive: true });
    tick();
  }

  function start() {
    initTabs();
    initStuck();
  }

  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
