/** For the agent that has a live call: the session the user talks to must not run it. The bridge and the compaction hook say this. */
export const HAND_OVER = 'Do not run this call from the session the user talks to. If this is that session, hand the call over now to a call '
  + 'agent at LOW reasoning effort: it takes over the events Monitor and the commands file, you go on with your own work. Claude Code: Agent '
  + 'tool, subagent_type "general-purpose", effort "low", call context in the prompt; or subagent_type "fork" if this session itself runs at '
  + 'low effort (a fork inherits it). Do not start a second bridge. Then stop your own Monitor. How: harvest-meeting skill, "Hand over a '
  + 'running call". Another host: use a sub-agent/background worker if your host has one. Stay in the call yourself only if it has none, the '
  + 'user asked for it, or this is a one-shot run. Already the agent for this call? Go on, think briefly, never start another.';
