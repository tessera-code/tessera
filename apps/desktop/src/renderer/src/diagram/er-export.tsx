import { renderToStaticMarkup } from "react-dom/server";
import type { Layout, Measure } from "./er-layout";
import type { Diagram } from "./er-model";
import { ErDrawing, PAPER_PALETTE } from "./ErDrawing";

/** Exported diagrams: the whole diagram, in colours for paper, as an SVG file or a PNG made from it. */

const MARGIN = 24;

export interface ExportedSvg {
  text: string;
  width: number;
  height: number;
}

export function diagramSvg(diagram: Diagram, layout: Layout, measure: Measure): ExportedSvg {
  const width = Math.ceil(layout.width + 2 * MARGIN);
  const height = Math.ceil(layout.height + 2 * MARGIN);
  const markup = renderToStaticMarkup(
    <svg xmlns="http://www.w3.org/2000/svg" width={width} height={height} viewBox={`${-MARGIN} ${-MARGIN} ${width} ${height}`}>
      <rect x={-MARGIN} y={-MARGIN} width={width} height={height} fill={PAPER_PALETTE.background} />
      <ErDrawing diagram={diagram} layout={layout} palette={PAPER_PALETTE} measure={measure} />
    </svg>,
  );
  return { text: `<?xml version="1.0" encoding="UTF-8"?>\n${markup}\n`, width, height };
}

/** Browsers refuse canvases much bigger than this, in pixels. */
const MAX_SIDE = 16_384;
const MAX_AREA = 100_000_000;

/** The scale a PNG is drawn at: twice the size for sharp text, less when that would be too big. */
export function pngScale(width: number, height: number): number {
  return Math.min(2, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));
}

/** Draws the SVG onto a canvas and returns the PNG file's bytes. */
export async function svgToPng(svg: ExportedSvg): Promise<Uint8Array> {
  const scale = pngScale(svg.width, svg.height);
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.text)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(svg.width * scale));
  canvas.height = Math.max(1, Math.floor(svg.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Couldn't draw the picture.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("Couldn't make the PNG: the diagram may be too big. Try exporting it as SVG.");
  return new Uint8Array(await blob.arrayBuffer());
}
