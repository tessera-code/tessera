// A static site: `astro build` writes plain HTML, CSS and a little JavaScript to dist/.
import { defineConfig } from "astro/config";

export default defineConfig({
  // Replace with the real address once the domain is settled (#1); used for canonical links.
  site: "https://tessera-code.github.io",
  trailingSlash: "ignore",
  build: { format: "directory" },
});
