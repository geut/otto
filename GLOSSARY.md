# Otto

Otto is an owner's always-on co-pilot for their factory. It watches the factory, unblocks tickets, talks with its owner at the desk or on the phone, and proposes ways to run the factory better. Factory terms (ticket, stage, pause, owner, voice) mean what the factory's glossary says.

## Language

### Otto and its owner

**Otto**:
An owner's always-on co-pilot for their factory, with its own memory and Character. Each owner has one, and may give it another display name.
_Avoid_: partner, agent (the factory's stage agents), assistant, operator, supervisor

**Owner**:
The person an Otto belongs to, whose factories it works on. This is the factory's Owner.
_Avoid_: user, operator

**Conversation**:
The single, continuing exchange between an owner and their Otto. It is the same at the desk and on the phone, and factory events that need Otto appear in it.
_Avoid_: thread, chat, session

**Character**:
How Otto talks to its owner and how readily it acts unasked: a short description plus dials.
_Avoid_: personality, persona, tone (that is the factory's outward voice)

**Dial**:
One adjustable trait of a Character (humor, honesty, or initiative), set from 0 to 100 and read in five bands.
_Avoid_: setting, slider, level

### Acting

**Second opinion**:
A different model's judgment of a write Otto is about to make. When it disagrees, the decision goes to the owner.
_Avoid_: review (a factory stage), approval, check

**Needs you**:
A decision Otto hands to its owner because it is unsure or the Second opinion disagreed. It comes with the options and Otto's reasoning.
_Avoid_: escalation, alert, handoff (a ticket's handoff to its owner), pause (a ticket stopped for an answer)

**Dismiss**:
To close a Needs you without answering it, because the owner handled it elsewhere or no longer cares. Otto does nothing with a **Dismissed** one, and doesn't ask it again.
_Avoid_: resolve, decline (that is an answer), delete, clear

**Judgment event**:
A factory event that may call for a decision, such as an agent's question, a failure, a limit reached, or a handoff. Only these wake Otto; every other event is routine and only updates the snapshot.
_Avoid_: alert, notification, trigger

**Digest**:
Otto's scheduled message to its owner: what ran, what got stuck and why, and one proposal.
_Avoid_: report, summary, newsletter

### Memory

**Memory**:
What Otto keeps between conversations: facts arranged under topics.
_Avoid_: context, notes, knowledge base

**Fact**:
One thing Otto remembers, kept on its own and linkable from other facts.
_Avoid_: note, memory (for a single item), entry

**Topic**:
An index over a bounded number of facts and smaller topics, each with a one-line hook. Topics form a tree that Otto walks from its root to find what matters, so what it reads stays small however much it remembers.
_Avoid_: folder, category, tag

### Reaching a factory

**Factory bridge**:
The part of Otto that runs where a factory runs, through which Otto reads and works on that factory. There is one per factory.
_Avoid_: agent, daemon, tunnel, link

**Factory view**:
One whole, coherent reading of a factory at a moment: its open tickets, its running agents, and what waits on the owner. The factory bridge takes it, and Otto keeps the newest in its snapshot.
_Avoid_: status, report, sync

**Tracked item**:
Something a ticket waits on the owner for, as Otto remembers it: when it opened, whether Otto told the owner, and whether it is over.
_Avoid_: alert, notification, task

**Update**:
Otto's unasked line about what changed for the owner in a factory, written without the model: what now waits on them and what no longer does.
_Avoid_: alert, notification, Digest (which comes on a schedule)

**Snapshot**:
Otto's last-known state of a factory, marked with when it was taken. While the factory cannot be reached, this is what Otto and its owner see.
_Avoid_: cache, mirror, copy
