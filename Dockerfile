FROM node:22-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Allow git operations on bind-mounted host worktrees inside the container
RUN git config --global --add safe.directory '*' \
  && git config --global user.name "SandForge Agent" \
  && git config --global user.email "agent@sandforge.local"

WORKDIR /workspace
