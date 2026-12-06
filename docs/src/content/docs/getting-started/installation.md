---
title: Installation
description: Install Axiom Wiki via npm, yarn, pnpm, or Docker.
---

## Requirements

Axiom Wiki needs **Node.js 22.13 or newer** (any current LTS release). On an older Node it prints what it found and where to get a newer one, then exits before doing anything else. Check yours with `node --version`.

## pnpm / npm / yarn

```bash
pnpm add -g axiom-wiki
```

```bash
npm install -g axiom-wiki
```

```bash
yarn global add axiom-wiki
```

**Run without installing:**

```bash
pnpm dlx axiom-wiki init
```

Both `axiom-wiki` and the shorthand `axwiki` are available after install.

**Lighter install.** The local reranker pulls in a native ONNX Runtime, which makes a full install about 700 MB. If you use a different reranker (or none), skip it:

```bash
npm install -g axiom-wiki --omit=optional   # about 220 MB
```

Everything works without it except the `local` reranker; see [Rerankers](/axiom-wiki/reference/rerankers/).

## From source

```bash
git clone https://github.com/abubakarsiddik31/axiom-wiki.git
cd axiom-wiki
pnpm install && pnpm build
pnpm link --global
axiom-wiki init
```

## Docker

```bash
docker run -it -v $(pwd):/wiki axiomwiki/axiom-wiki init
```

See the [Docker section](#docker-compose) below for Compose examples.

## Docker Compose

**Cloud provider:**

```yaml
services:
  axiom-wiki:
    image: axiomwiki/axiom-wiki
    volumes:
      - ./axiom:/wiki
    environment:
      - GOOGLE_GENERATIVE_AI_API_KEY=${GOOGLE_GENERATIVE_AI_API_KEY}
```

**With Ollama (fully offline):**

```yaml
services:
  axiom-wiki:
    image: axiomwiki/axiom-wiki
    volumes:
      - ./wiki:/app/wiki
      - ./raw:/app/raw
    environment:
      - OLLAMA_BASE_URL=http://ollama:11434/api
  ollama:
    image: ollama/ollama
    volumes:
      - ollama_data:/root/.ollama
volumes:
  ollama_data:
```
