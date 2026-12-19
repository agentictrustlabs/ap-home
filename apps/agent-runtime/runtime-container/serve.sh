#!/bin/sh
set -eu
agent=${AP_RUNTIME_AGENT-acp-stub-agent}
case "$agent" in
  acp-stub-agent) unset ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN ;;
  claude-code-acp)
    if ! command -v claude-code-acp >/dev/null || ! command -v claude >/dev/null; then
      echo "claude-code-acp requires an operator image with both claude-code-acp and claude" >&2
      exit 1
    fi ;;
  *) echo "Unsupported AP_RUNTIME_AGENT" >&2; exit 1 ;;
esac
exec ap-runtime serve --member "$AP_RUNTIME_MEMBER" --agent "$agent" --host 0.0.0.0 --port 8080
