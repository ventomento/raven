/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { h } from "../dom.js";

const SVG_NS = "http://www.w3.org/2000/svg";

// Stroked 24x24 outlines, drawn in currentColor so they follow the button's
// text colour.
const PATHS = {
  back: ["M19 12H5", "M12 19l-7-7 7-7"],
  edit: ["M4 20h4L19 9l-4-4L4 16z", "M13 7l4 4"],
  bell: [
    "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9",
    "M10.3 21a1.94 1.94 0 0 0 3.4 0",
  ],
};

export function icon(name) {

  const svg = document.createElementNS(SVG_NS, "svg");

  for (const [key, value] of Object.entries({
    viewBox: "0 0 24 24",
    width: "18",
    height: "18",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false",
  })) {
    svg.setAttribute(key, value);
  }

  for (const d of PATHS[name]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }

  return svg;
}

// A square button that shows only an icon. The label is its accessible name
// and its hover tooltip.
export function iconButton(name, label, onclick, className = "ghost") {
  return h("button", {
    class: `${className} icon`,
    type: "button",
    title: label,
    "aria-label": label,
    onclick,
  }, icon(name));
}
