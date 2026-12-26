# Remote Audio website

Run these commands from website/ with Node.js 26 and npm.

~~~sh
npm ci
npm run dev
~~~

The Astro homepage is at / and the Starlight guides are at /docs/. UI SDK web components enhance the homepage links and repository tooltip. The development server exposes window.agent for UI SDK testing.

Edit the public Markdown files in ../docs/. The allowlist in astro.config.mjs generates Starlight pages under src/content/docs/ when Astro starts. Restart the dev server after editing Markdown. Keep the allowlist and the repository ignore rules in sync when adding a guide. The local drafts/ directory is excluded from Git and the build.

## Verify and deploy

~~~sh
npm run check
npm run build
npx playwright install chromium
npm test
npm run preview
~~~

Search uses the production Pagefind index. The tests launch the dev and preview servers on loopback ports 4390 and 4391.

The homepage and guides share the GitHub URL in `repo.mjs`. Set Astro’s site option once the public domain is known to enable the sitemap. Deploy only dist/ at the domain root. No app server or account credentials are needed.

Inter is bundled under the SIL Open Font License in public/assets/Inter-OFL.txt. The player image shows Android test data.
