import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { repo } from "./repo.mjs";

const guides = [
  "README",
  "installation",
  "self-hosting",
  "configuration",
  "android",
  "marketplace",
  "troubleshooting",
  "integrations-and-terms",
];
const output = new URL("./src/content/docs/docs/", import.meta.url);
mkdirSync(output, { recursive: true });
for (const name of guides) {
  const file = new URL("../docs/" + name + ".md", import.meta.url);
  const source = readFileSync(file, "utf8").trim();
  const [heading, ...lines] = source.split(/\r?\n/);
  const body = lines
    .join("\n")
    .replace(/\]\(\.\.\//g, "](" + repo + "/blob/main/")
    .replace(/\]\(README\.md\)/g, "](/docs/)")
    .replace(/\]\(([\w-]+)\.md\)/g, "](/docs/$1/)");
  const slug = name === "README" ? "index" : name;
  writeFileSync(
    new URL(slug + ".md", output),
    "---\ntitle: " + JSON.stringify(heading.slice(2)) + "\n---\n" + body + "\n",
  );
}

export default defineConfig({
  integrations: [
    starlight({
      title: "Remote Audio",
      customCss: ["./src/styles/docs.css"],
      social: [{ icon: "github", label: "GitHub", href: repo }],
      sidebar: ["docs", ...guides.slice(1).map((name) => "docs/" + name)],
    }),
  ],
});
