# Overview

Scheduled prompts for **Claude Code**. Each project folder keeps its tasks in a `domek.json` file:
a **name**, **when** and a **prompt**. At the scheduled time domek.sh runs `claude -p "<prompt>"` in that
folder, saves the result to the run history, has a small agent **verify** that the task was actually done, and lets
you **jump into the session** (`claude --resume`) to continue the conversation.

`domek app` opens the desktop app (`domek serve`: the same in a browser and on the phone) with **all your projects**:
every folder with a `domek.json` on your disk is found automatically. Every action also has a `domek` command.
