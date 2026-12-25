/** For the agent that has a live call: the session the user talks to must not run it. The bridge and the compaction hook say this. */
export const HAND_OVER = 'Do not run this call from the session the user talks to. If this is that session, hand the call over now and go on '
  + 'with your own work: start a fork of this session (Claude Code: Agent tool, subagent_type "fork") that takes over the Monitor on the '
  + 'events file and the commands file. The bridge keeps running; do not start a second one. Then stop your own Monitor and wait for the '
  + 'fork\'s report. How: harvest-meeting skill, "Hand over a running call". No forks: use a sub-agent/background worker if your host has one. '
  + 'Stay in the call yourself only if your host has neither, the user asked for it, or this is a one-shot run. '
  + 'If you are already the fork or worker for this call, go on; never start another.';
