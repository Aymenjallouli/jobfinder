<div align="center">

# Jobfinder

**A self-hosted job and client finder for developers.**<br>
It reads fresh postings, scores each one against your CV with AI, writes a short
email, and saves it as a draft in your mailbox with your CV attached.<br>
You read it and press send. It never sends anything itself.

[![Node 22](https://img.shields.io/badge/node-22-0e1116?style=flat-square)](https://nodejs.org)
[![Docker](https://img.shields.io/badge/docker-ready-0e1116?style=flat-square)](#quick-start)
[![AI: Claude or any OpenAI-compatible API](https://img.shields.io/badge/AI-Claude%20%7C%20OpenAI--compatible-d7261e?style=flat-square)](#ai-providers)
[![License: MIT](https://img.shields.io/badge/license-MIT-0e1116?style=flat-square)](LICENSE)

<img src="docs/inbox.png" alt="The Jobfinder inbox: postings scored out of 10, each with a one-line reason and a button to write the email" width="900">

</div>

## What it does

| Step | What happens |
| --- | --- |
| **Collect** | Asks free job feeds for your keywords every few hours. Your rules (remote only, posted this week, not senior, your stack) drop the rest before any AI call, along with posts that ask you for money and companies you excluded. |
| **Score** | The AI rates each post out of 10 against your CV: stack, seniority, whether they can hire where you live, pay and freshness. Young startups and posts with a real person to reach score higher; fees, commission-only work and AI-training task farms score 0. Only posts that clear your bar are shown. |
| **Find the contact** | Uses an email only if it is written on the posting or the company's own site, keeps the page it came from, and checks the domain receives mail. With Claude, also looks for the founder's, CTO's or recruiter's LinkedIn profile. Addresses and profiles are never guessed. |
| **Write** | For strong matches, writes a short email (80 to 130 words) in the posting's language, following your own writing rules. |
| **Draft** | Saves it to your mailbox's Drafts folder with your CV PDF attached, unchanged. |
| **Track** | Watches your inbox and moves an item to Replies when someone answers. |

<img src="docs/detail.png" alt="An opportunity opened: the score breakdown, why it fits, what to watch out for, and how to apply" width="900">

```mermaid
flowchart LR
  A[Job feeds<br>client boards<br>web search] --> B[Your rules<br>no AI, free]
  B --> C[AI score<br>out of 10]
  C --> D[Contact from<br>the posting]
  D --> E[AI writes<br>the email]
  E --> F[Draft in your<br>mailbox + CV]
  F --> G[You send it]
```

## Quick start

You need Docker, a CV as a PDF, and one AI provider.

```bash
git clone https://github.com/Aymenjallouli/jobfinder.git
cd jobfinder
cp .env.example .env        # choose your AI provider and add your mailbox
docker compose up -d --build
```

Open **http://localhost:4310**. On first start a `profile/` folder is created from
[`profile.example/`](profile.example). Fill it in:

1. **`profile/profile.json`**: your name, country, the regions you can be hired from, your links and signature.
2. **Your CV PDF** in `profile/` (`cv-en.pdf` by default). Add one per language, e.g. `"cv": { "en": "cv-en.pdf", "fr": "cv-fr.pdf" }`, and the posting's language picks which one is attached.
3. **`profile/targeting.md`**: the roles you want and your hard requirements.
4. **`profile/writing.md`**: how your emails should sound.

Then click **Search now**. Changes to these files apply on the next search, with no restart needed.

<details>
<summary>Run without Docker</summary>

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env
npm start
```

With the `claude` provider and Claude Code logged in on the same machine, no token is needed.
</details>

## AI providers

Pick one in `.env`. Your CV and the postings go to that provider; nothing else leaves your machine.

| Provider | `.env` | Web search | Notes |
| --- | --- | :---: | --- |
| **Claude, subscription** | `AI_PROVIDER=claude`<br>`CLAUDE_CODE_OAUTH_TOKEN=` from `claude setup-token` | Yes | Uses your Claude plan's usage, no API bill. |
| **Claude, API key** | `AI_PROVIDER=claude`<br>`ANTHROPIC_API_KEY=` | Yes | Pay per use. |
| **OpenAI** | `AI_PROVIDER=openai`<br>`AI_API_KEY=` `AI_MODEL=` | No | |
| **Google Gemini** | `AI_PROVIDER=openai`<br>`AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai` | No | Has a free tier. |
| **Groq** | `AI_PROVIDER=openai`<br>`AI_BASE_URL=https://api.groq.com/openai/v1` | No | Has a free tier. |
| **OpenRouter** | `AI_PROVIDER=openai`<br>`AI_BASE_URL=https://openrouter.ai/api/v1` | No | Many models, some free. |
| **Ollama (local)** | `AI_PROVIDER=openai`<br>`AI_BASE_URL=http://host.docker.internal:11434/v1` | No | Fully local, no key. |

Any service that speaks the OpenAI chat-completions API works the same way. Without web
search, the free feeds, scoring, writing and drafts all work; only the AI web-search sources
(LinkedIn posts, client requests) and the deeper contact search are skipped.

## Your mailbox

Drafts are saved over IMAP. With Gmail:

1. Turn on 2-step verification for the Google account.
2. Create an app password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
3. Put the address in `IMAP_USER` and the 16-letter app password in `IMAP_PASS`.
4. In the dashboard, open **Settings** and click **Test the mailbox**.

Other providers work with `IMAP_HOST` and `IMAP_PORT`. Microsoft 365 work and school
accounts usually block password sign-in for IMAP; use a personal mailbox instead.

## Sources

| Source | Kind | Key needed |
| --- | --- | :---: |
| [Himalayas](https://himalayas.app) (filtered to your country) | Remote jobs | No |
| [Remote OK](https://remoteok.com) and [Jobicy](https://jobicy.com) (searched by your keywords) | Remote jobs | No |
| [Remotive](https://remotive.com), [We Work Remotely](https://weworkremotely.com) | Remote jobs | No |
| Hacker News: *Who is hiring* and *Seeking freelancer* | Jobs and projects, often from startups | No |
| [Arbeitnow](https://www.arbeitnow.com) (off by default: mostly Germany, no search) | Jobs in Europe | No |
| [Codeur.com](https://www.codeur.com), [Freelancer.com](https://www.freelancer.com) (off by default: replying costs money) | Client projects | No |
| Google Jobs through [JSearch](https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch) | LinkedIn, Indeed, Glassdoor and Welcome to the Jungle listings | Free key |
| AI web search | LinkedIn Jobs and posts, Welcome to the Jungle, Wellfound, Indeed, client requests | Claude |

Feeds that offer a search are asked only for your `search.jobKeywords`. The others
(Remotive, We Work Remotely, Hacker News) return everything, and your rules sort it
locally in a second, at no cost: only what survives reaches the AI.

Every posting links back to its source, as Remotive, Remote OK and Jobicy ask.
`npm run check:sources` tests every feed without calling the AI.

## Settings

Everything else is on the **Settings** page: how often to search, which sources to use,
keywords that keep or drop a post, the score that triggers writing, models and effort.
To ship your own defaults with your profile, put them in `profile/settings.json`
([example](profile.example/settings.json)). Notable keys:

| Key | What it does |
| --- | --- |
| `search.doNotClaim` | Skills you do not have. The AI never claims them. |
| `search.excludeLocations` | Drop jobs limited to these places, unless they also name one of your regions. |
| `search.excludeCompanies` | Never show these companies (matched as whole words), for example AI-training task platforms. |
| `search.jobKeywords` | What the searchable feeds are asked for: one tag or phrase each. |
| `pipeline.reviewMinScore` | Posts below this score are hidden. |
| `email.avoidPhrases` | Phrases (regular expressions) your emails must never contain. A draft that has one is rewritten once, then flagged. |
| `pipeline.autoTailorMinScore` | Write the email automatically from this score up. |
| `pipeline.autoDraft` | Save drafts to the mailbox without asking. |

## Usage and cost

Scoring takes about 30 seconds per batch of 8 postings, and an email about 20 seconds.
The AI web searches are the costly part: they are capped per run and can be turned off.
When a provider reports a usage or rate limit, Jobfinder pauses AI calls for 30 minutes
and keeps collecting. **Activity** lists every AI call and its duration.

## Privacy

- Runs on your machine. The dashboard listens on `127.0.0.1` only and has no login, so do not expose it.
- Your profile, CV, database and `.env` are gitignored.
- It saves drafts only. There is no code that sends email.

## Project structure

```
src/
  ai/            AI providers: claude (Agent SDK), openai (any compatible API)
  sources/       job feeds and the AI web search
  pipeline/      collect, score, contacts, write, drafts, scheduler
  util/          http, text, pool
  config.js      environment variables
  profile.js     your profile folder: profile.json, CV PDFs, writing rules
  settings.js    defaults, profile/settings.json, saved settings
  server.js      HTTP API and the dashboard
web/             the dashboard (plain HTML, CSS and JavaScript, no build step)
profile.example/ templates copied to profile/ on first start
```

## License

[MIT](LICENSE)
