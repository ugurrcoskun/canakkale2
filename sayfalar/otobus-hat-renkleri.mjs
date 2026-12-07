// Soft versions of the municipal line colors, with distinct shades for shared colors.
const LINE_COLORS = new Map([
  ["c1", "#94b4ff"],
  ["c3", "#f69b99"],
  ["c3-ekspres", "#fac1b5"],
  ["c4-ekspres", "#b8c8ff"],
  ["c5", "#a5d78d"],
  ["c7", "#f4db76"],
  ["c8", "#ffd191"],
  ["c9", "#dca7e8"],
  ["c10", "#bca5f7"],
  ["c960", "#bfc1cb"],
  ["ct3", "#c9d7db"],
  ["ct3-ekspres", "#dde1e8"],
  ["c11k", "#edbf94"],
  ["c11k-ekspres", "#f7dfb0"],
  ["c11g", "#d5aa76"],
  ["c11c", "#cf9a87"],
  ["ct1", "#e5ccae"],
  ["ct2", "#d9b7a0"],
]);

export function lineColor(slug) {
  return LINE_COLORS.get(slug) ?? "#d6dafa";
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

export function busIconElement(slug = "", size = 20) {
  const color = slug ? lineColor(slug) : "var(--line-color, #8d9cf4)";
  const svg = svgNode("svg", {
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    class: "bus-svg-icon",
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.append(
    svgNode("rect", { x: 1.5, y: 7.5, width: 2.2, height: 4.2, rx: 0.8, fill: "#111" }),
    svgNode("rect", { x: 20.3, y: 7.5, width: 2.2, height: 4.2, rx: 0.8, fill: "#111" }),
    svgNode("rect", { x: 5.5, y: 18.2, width: 3.4, height: 3.6, rx: 1, fill: "#111" }),
    svgNode("rect", { x: 15.1, y: 18.2, width: 3.4, height: 3.6, rx: 1, fill: "#111" }),
    svgNode("rect", {
      x: 3.8, y: 2.5, width: 16.4, height: 16.4, rx: 3.2,
      fill: color, stroke: "#111", "stroke-width": 1.9,
    }),
    svgNode("line", {
      x1: 8.2, y1: 5.1, x2: 15.8, y2: 5.1,
      stroke: "#111", "stroke-width": 1.6, "stroke-linecap": "round",
    }),
    svgNode("rect", {
      x: 6.1, y: 7.1, width: 11.8, height: 5.8, rx: 1.2,
      fill: "#fff", stroke: "#111", "stroke-width": 1.6,
    }),
    svgNode("circle", { cx: 7.6, cy: 15.9, r: 1.4, fill: "#ffde59", stroke: "#111", "stroke-width": 1.2 }),
    svgNode("circle", { cx: 16.4, cy: 15.9, r: 1.4, fill: "#ffde59", stroke: "#111", "stroke-width": 1.2 }),
    svgNode("line", {
      x1: 10.4, y1: 15.9, x2: 13.6, y2: 15.9,
      stroke: "#111", "stroke-width": 1.5, "stroke-linecap": "round",
    }),
  );
  return svg;
}

export function mapBusPinElement(slug, labelText = "", estimated = false) {
  const pin = document.createElement("span");
  pin.className = `map-bus-pin${estimated ? " is-estimated" : ""}`;
  pin.style.setProperty("--line-color", lineColor(slug));
  const token = document.createElement("span");
  token.className = "map-bus-token";
  token.append(busIconElement(slug, 22));
  pin.append(token);
  if (labelText) {
    const label = document.createElement("span");
    label.className = "map-bus-pin-label";
    label.textContent = labelText;
    pin.append(label);
  }
  return pin;
}
