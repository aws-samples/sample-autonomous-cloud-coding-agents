import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import starlight from '@astrojs/starlight';
import { remarkMermaid } from './plugins/remark-mermaid.mjs';
import remarkGfm from 'remark-gfm';
import starlightLinksValidator from 'starlight-links-validator';

export default defineConfig({
  site: 'https://aws-samples.github.io',
  base: '/sample-autonomous-cloud-coding-agents',
  markdown: {
    processor: unified({ remarkPlugins: [remarkMermaid, remarkGfm] }),
  },
  integrations: [
    starlight({
      title: 'ABCA Docs',
      // Fails `astro build` on a broken internal link or anchor in any page. No options on
      // purpose: there is no list of excluded links, and no report file is written into the tree.
      plugins: [starlightLinksValidator()],
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/aws-samples/sample-autonomous-cloud-coding-agents',
        },
      ],
      components: {
        Search: './src/components/Search.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        Sidebar: './src/components/Sidebar.astro',
      },
      head: [
        {
          tag: 'script',
          content:
            "(function(){try{if(typeof localStorage!=='undefined'){var k='starlight-theme';if(localStorage.getItem(k)===null)localStorage.setItem(k,'dark');}}catch(e){}})();",
        },
        {
          tag: 'script',
          attrs: { type: 'module' },
          content:
            "import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.esm.min.mjs';mermaid.initialize({startOnLoad:true,theme:document.documentElement.dataset.theme==='light'?'default':'dark'});",
        },
      ],
      sidebar: [
        { label: 'Introduction', slug: 'index' },
        {
          label: 'Getting Started',
          items: [
            { label: 'Quick Start', slug: 'getting-started/quick-start' },
            { label: 'Deployment Guide', slug: 'getting-started/deployment-guide' },
            { slug: 'getting-started/cost-attribution' },
          ],
        },
        {
          label: 'Using the Platform',
          items: [
            { slug: 'using/overview' },
            { slug: 'using/roles' },
            { slug: 'using/prerequisites' },
            { slug: 'using/workflows' },
            { slug: 'using/authentication' },
            { slug: 'using/using-the-rest-api' },
            { slug: 'using/using-the-cli' },
            { slug: 'using/approval-gates-cedar-hitl' },
            { slug: 'using/webhook-integration' },
            { slug: 'using/slack-setup-guide' },
            { slug: 'using/linear-setup-guide' },
            { slug: 'using/jira-setup-guide' },
            { slug: 'using/deploy-preview-screenshots-guide' },
            { slug: 'using/task-lifecycle' },
            { slug: 'using/what-the-agent-does' },
            { slug: 'using/tips-for-being-a-good-citizen' },
          ],
        },
        {
          label: 'Customizing',
          items: [
            { slug: 'customizing/repository-onboarding' },
            { slug: 'customizing/per-repo-overrides' },
            { label: 'Prompt Engineering', slug: 'customizing/prompt-engineering' },
            { label: 'Cedar Policies', slug: 'customizing/cedar-policies' },
          ],
        },
        {
          label: 'Developer Guide',
          items: [
            { slug: 'developer-guide/introduction' },
            { slug: 'developer-guide/where-to-make-changes' },
            { slug: 'developer-guide/installation' },
            { slug: 'developer-guide/repository-preparation' },
            { slug: 'developer-guide/model-configuration' },
            { slug: 'developer-guide/project-structure' },
            { slug: 'developer-guide/contributing' },
          ],
        },
        {
          label: 'Architecture',
          collapsed: true,
          items: [
            { slug: 'architecture/architecture' },
            { slug: 'architecture/vision' },
            { slug: 'architecture/workflows' },
            { slug: 'architecture/registry' },
            { slug: 'architecture/orchestrator' },
            { slug: 'architecture/surface-agnostic-orchestration' },
            { slug: 'architecture/security' },
            { slug: 'architecture/cedar-hitl-gates' },
            { slug: 'architecture/interactive-agents' },
            { slug: 'architecture/identity-and-auth' },
            { slug: 'architecture/deployment-roles' },
            { slug: 'architecture/memory' },
            { slug: 'architecture/api-contract' },
            { slug: 'architecture/compute' },
            { slug: 'architecture/ecs-rightsized-planning' },
            { slug: 'architecture/input-gateway' },
            { slug: 'architecture/observability' },
            { slug: 'architecture/cost-model' },
            { slug: 'architecture/bedrock-cost-attribution' },
            { slug: 'architecture/ci-build-performance' },
            { slug: 'architecture/evaluation' },
            { slug: 'architecture/attachments' },
            { slug: 'architecture/repo-onboarding' },
          ],
        },
        {
          label: 'Decisions',
          collapsed: true,
          items: [{ autogenerate: { directory: 'decisions' } }],
        },
      ],
    }),
  ],
});
