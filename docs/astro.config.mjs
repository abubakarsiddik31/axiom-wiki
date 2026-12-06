import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://abubakarsiddik31.github.io',
  base: '/axiom-wiki',
  integrations: [
    starlight({
      title: 'Axiom Wiki',
      description: 'The wiki that maintains itself.',
      customCss: ['./src/styles/custom.css'],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/abubakarsiddik31/axiom-wiki' },
      ],
      editLink: {
        baseUrl: 'https://github.com/abubakarsiddik31/axiom-wiki/edit/main/docs/',
      },
      sidebar: [
        {
          label: 'Getting Started',
          items: [
            { label: 'Introduction', slug: '' },
            { label: 'Installation', slug: 'getting-started/installation' },
            { label: 'Quick Start', slug: 'getting-started/quick-start' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'Local Project Wiki', slug: 'guides/local-wiki' },
            { label: 'Codebase Mapping', slug: 'guides/mapping' },
            { label: 'Interactive Ingest', slug: 'guides/interactive-ingest' },
            { label: 'Ollama (Offline)', slug: 'guides/ollama' },
            { label: 'MCP Integration', slug: 'guides/mcp' },
            { label: 'Revisit', slug: 'guides/revisit' },
            { label: 'Obsidian', slug: 'guides/obsidian' },
            { label: 'Desktop app (experimental)', slug: 'guides/desktop' },
            { label: 'Chrome extension', slug: 'guides/chrome-extension' },
            {
              label: 'Migration',
              items: [
                { label: 'Overview', slug: 'guides/migration' },
                { label: 'v0.6.0 → v0.7.0', slug: 'guides/v070-migration' },
              ],
            },
          ],
        },
        {
          label: 'Commands',
          items: [
            { label: 'init', slug: 'commands/init' },
            { label: 'ingest', slug: 'commands/ingest' },
            { label: 'import', slug: 'commands/import' },
            { label: 'query', slug: 'commands/query' },
            { label: 'threads', slug: 'commands/threads' },
            { label: 'map', slug: 'commands/map' },
            { label: 'sync', slug: 'commands/sync' },
            { label: 'watch', slug: 'commands/watch' },
            { label: 'clip', slug: 'commands/clip' },
            { label: 'scout', slug: 'commands/scout' },
            { label: 'sources', slug: 'commands/sources' },
            { label: 'review', slug: 'commands/review' },
            { label: 'graph', slug: 'commands/graph' },
            { label: 'serve', slug: 'commands/serve' },
            { label: 'export', slug: 'commands/export' },
            { label: 'maintain', slug: 'commands/maintain' },
            { label: 'revisit', slug: 'commands/revisit' },
            { label: 'rerank', slug: 'commands/rerank' },
            { label: 'model', slug: 'commands/model' },
            { label: 'status', slug: 'commands/status' },
            { label: 'embed', slug: 'commands/embed' },
            { label: 'lint', slug: 'commands/lint' },
            { label: 'auth', slug: 'commands/auth' },
            { label: 'mcp', slug: 'commands/mcp' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'Wiki Structure', slug: 'reference/wiki-structure' },
            { label: 'File Types', slug: 'reference/file-types' },
            { label: 'LLM Providers', slug: 'reference/providers' },
            { label: 'Rerankers', slug: 'reference/rerankers' },
            { label: 'Cost Tracking', slug: 'reference/cost-tracking' },
            { label: '.axiomignore', slug: 'reference/axiomignore' },
          ],
        },
        {
          label: 'Release notes',
          collapsed: true,
          autogenerate: { directory: 'release-notes' },
        },
      ],
    }),
  ],
});
