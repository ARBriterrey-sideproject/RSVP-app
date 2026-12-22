# AWS setup

AWS is wired into this project through the **Agent Toolkit for AWS**, so an AI coding session can discover and use AWS skills and call AWS APIs on a contributor's behalf. This file is the reference. `.claude/rules/aws.md` is the short version Claude Code loads automatically.

## What AWS is for here

- **Rekognition face search** for the photo gallery (`feat/face-search`; see [rekognition-face-search-setup.md](rekognition-face-search-setup.md) if present on your branch).
- Nothing else. Guests are served from Vercel, data lives in Firebase. Don't move hosting, auth or storage onto AWS without asking the owner.

## Facts

| | |
|---|---|
| AWS experience | "New AWS experience" (say *project*, not *account*; managed IAM) |
| Region | `ap-southeast-2` |
| Agent Toolkit endpoint | `us-east-1` only, whatever your own region is |
| Owner's CLI profile | `ARB-aws` (profile names are local; pick your own) |
| Credentials | None in the repo. Browser sign-in only, via `aws login` |

For the project's AWS account ID or access to the project, ask the owner. Collaborators are invited by email in AWS Settings (settings.aws.com), not through IAM users.

## Set it up on your machine

Follow the official guide: <https://raw.githubusercontent.com/aws/agent-toolkit-for-aws/refs/heads/main/setup-instructions/setup.md>, with region `ap-southeast-2` and the new AWS experience. Or paste this into your AI tool:

> Set up Agent Toolkit for AWS by following instructions: https://raw.githubusercontent.com/aws/agent-toolkit-for-aws/refs/heads/main/setup-instructions/setup.md. Your AWS Region is: ap-southeast-2. AWS experience: The new AWS experience.

It installs uv and the AWS CLI, runs `aws login --profile <name>` (browser sign-in), installs the AWS skills, and adds an `aws-mcp` server to your tool's MCP config.

**One step that is easy to miss:** the generated `aws-mcp` entry must carry your profile, or the server fails with `JSON-RPC error: -32602`:

```json
"aws-mcp": {
  "command": "uvx",
  "args": ["mcp-proxy-for-aws-cli@latest", "https://aws-mcp.us-east-1.api.aws/mcp", "--metadata", "INSTALL_SOURCE=aws-cli"],
  "env": { "AWS_MCP_PROXY_PROFILES": "<your-profile>" }
}
```

Use `AWS_MCP_PROXY_PROFILES`, not `AWS_PROFILE`. For several accounts, list the profiles space-separated. (OpenCode uses `environment` instead of `env`; Codex uses an `[mcp_servers.aws-mcp.env]` table.)

Sessions last 12 hours and renew for up to 90 days without another browser sign-in.

## Verify

```bash
aws sts get-caller-identity --profile <your-profile>
aws agent-toolkit list-available-skills --region us-east-1 --profile <your-profile>
```

If the first fails, run `aws login --profile <your-profile>`. If an AWS call that worked suddenly returns Access Denied, the project may have hit its spend limit (AWS Settings > Billing).

## Rules for contributors and for AI sessions

- Never commit AWS keys, `~/.aws/*`, or anything under `.env*`. Never paste credentials into chat; sign in with `aws login`.
- Keep Regional resources in `ap-southeast-2`, except face search (Amazon Rekognition), which belongs in `ap-south-1` (Mumbai) so guests' face data is held in India.
- Ask before creating anything that bills (Rekognition collections, S3 buckets, Lambda). Say what it is and offer to clean it up afterwards.
- Firebase and Vercel rules in CLAUDE.md still apply: staging first, no promotion to production without the owner.
