# Limpid Gate

**Fresh, independent proof before AI-written code merges.**

Limpid Gate is a GitHub App that blocks AI-written pull requests until there is proof for the *exact* code being merged:

- your CI results for that commit,
- a deterministic security scan,
- reviews from **two different model families** on Amazon Bedrock, neither of them the family that wrote the code.

Any new push or policy change makes the old proof **stale**. Every merge leaves an append-only record of what approved which commit, and on what evidence.

> Status: early build for the AWS **Amplify Your Ideas** competition (`#workplace-efficiency`).
> Live preview: https://preview-mqfx--limpid-gate.amplify.app

## Stack

- Next.js 16 on **AWS Amplify Gen 3** (managed Postgres, sign-in)
- **Amazon Bedrock** for the model reviewers
- AWS Lambda for background review jobs

## Develop

```bash
npm ci
npm run dev        # http://localhost:3000
npm run build
```

Deploy (maintainers): `aws amplifygen3 deploy` deploys to the `preview` environment.

## Origins

This project grew out of lessons from my earlier open-source local tool, [god-of-code-kit](https://github.com/magiccreater/god-of-code-kit). Limpid Gate is a new web application, built from scratch during the competition.

## License

[Apache-2.0](LICENSE)
