'use strict';
// Public metadata is applied to HTML and Markdown through the same layout.
const META = {
    '/': ['Code with Any AI Agent, One Harness', 'Run coding tasks on Claude Code, Codex, OpenCode, Aider or your own model: one open harness routes, hands off when stuck, and keeps every run.'],
    '/start': ['Get started with AI coding agents', 'Install the OpenVibe Codes harness, connect your coding agents, and run tasks locally with permissions, hand-offs and a saved event stream.'],
    '/run': ['Run AI Coding Tasks on Your Own Machine', 'Start a coding task from any browser and your own computer runs it with the agents and keys you have: watch live, get a patch, a branch or a pull request.'],
    '/harnesses': ['AI Coding Agent Catalog & Prices', 'Every coding agent OpenVibe.Codes routes tasks to — Claude Code, Codex, OpenCode, Aider, DeepSeek and your own models — with prices and limits.'],
    '/skills': ['Skills, Rules & MCP Servers for Coding Agents', 'Browse public skills, rules and MCP servers for coding agents. Version and sync them into Claude Code, Codex, OpenCode and Command Code.'],
    '/improve': ['Contribute to Open Source (OpenVibe)', 'Pick an open-source OpenVibe repository, describe a change, and run it on your machine to a reviewed pull request.'],
    '/loops': ['Product Loops: Checks That Keep Software Right', 'Evergreen checks (accessibility, security, speed, tests, docs) that measure with real tools, fix what matters, prove it and open a pull request.'],
    '/model-plans': ['AI Model Plans for Coding Tasks', 'Model plans choose how a coding task uses OpenVibe.AI models: single, pair, council or escalate modes with budgets, checked against the AI registry.'],
    '/updates': ['OpenVibe.Codes Changelog: What Shipped', 'Read the OpenVibe Codes update log for changes to coding agents, local runs, the harness, skills and the browser workspace.'],
    '/policy': ['Community Policy & Contributor Guide', 'Read the OpenVibe contributor guides and community policies, including the code of conduct, contributor ladder and moderation process.'],
};
function metadata(path, o) {
    const fixed = META[path];
    const title = fixed ? fixed[0] : String(o.title || 'OpenVibe Codes').slice(0, 43);
    const description = fixed ? fixed[1] : String(o.description || `${o.title}: contributor guidance and community policy for OpenVibe Codes and its open-source repositories.`).slice(0, 155);
    return { title, description };
}
function structuredData(path, o, canonical) {
    const nodes = [...(o.jsonLd || [])];
    if (path !== '/') nodes.push({ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'OpenVibe Codes', item: `${o.config.baseUrl}/` },
        ...(o.crumbs || []).filter(c => c.href).map((c, i) => ({ '@type': 'ListItem', position: i + 2, name: c.label, item: new URL(c.href, o.config.baseUrl).href })),
        { '@type': 'ListItem', name: o.title, item: canonical },
    ].map((item, i) => ({ ...item, position: i + 1 })) });
    const steps = path === '/run' ? [
        ['Add your computer', 'Pair your computer at openvibe.my/#machines: one command, which installs OpenVibe Link with its job worker.'],
        ['Describe the task', 'Sign in here and describe the task.'],
        ['Get the result', 'Your machine clones the repository, runs the agent and sends the result back.'],
    ] : path === '/start' ? [
        ['Install', 'Install Node.js 22 or newer, then install openvibe-codes with the command shown on this page.'],
        ['The agents it can use', 'Install any of the listed agents; the harness uses what is there and says why the rest are not.'],
        ['Use it', 'Run openvibe-codes run with your task. The exit code follows the result: 0 when the last agent finished, 1 when it did not.'],
    ] : null;
    if (steps) nodes.push({ '@context': 'https://schema.org', '@type': 'HowTo', name: o.title, url: canonical,
        step: steps.map(([name, text], i) => ({ '@type': 'HowToStep', position: i + 1, name, text })) });
    return nodes;
}
module.exports = { META, metadata, structuredData };
