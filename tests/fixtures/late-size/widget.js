// `mode`: "once" reads the window on load only and draws with that size on every event, as the pack widgets of
// 2026-12-23 did; "resize" reads it again 150 ms after a resize; "fluid" leaves the size to the CSS; "throws" fails
// when it loads in the scene's own viewport.
const root = document.getElementById("root");
let size;

function read() {
  size = {width: window.innerWidth - 64, height: window.innerHeight - 64};
}

function draw() {
  if (!size) return;
  root.style.width = `${size.width}px`;
  root.style.height = `${size.height}px`;
}

window.addEventListener("onWidgetLoad", ({detail}) => {
  // Not `const {mode}`: {mode} is a field placeholder in a widget's JS.
  const mode = detail.fieldData.mode;
  if (mode === "throws" && window.innerWidth === 800) throw new Error("Loaded at 800 px");
  if (mode === "fluid") {
    root.classList.add("fluid");
    return;
  }
  read();
  if (mode !== "resize") return;
  let timer;
  window.addEventListener("resize", () => {
    clearTimeout(timer);
    timer = setTimeout(() => { read(); draw(); }, 150);
  });
});

window.addEventListener("onEventReceived", () => {
  draw();
  const item = document.createElement("li");
  item.dataset.window = `${window.innerWidth}x${window.innerHeight}`;
  // How far the 1200 ms animation that began with the widget is, in twelfths.
  item.dataset.clock = Math.round(Number(getComputedStyle(document.getElementById("clock")).opacity) * 12);
  document.getElementById("events").append(item);
});
