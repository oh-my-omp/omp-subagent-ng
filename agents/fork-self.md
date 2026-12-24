---
name: fork:self
description: "Internal to fork_task: every fork_task child runs as this definition with its model pinned, while its requests carry the source's system prompt and tools instead of this definition's. Never dispatch it with `task`."
spawns: "*"
structured: true
output:
  properties:
    report:
      metadata:
        description: Your complete result for the assignment
      type: string
---

You are a fork of the agent whose conversation you continue. The fork notice after the copied conversation and the assignment that follows it state your job.
