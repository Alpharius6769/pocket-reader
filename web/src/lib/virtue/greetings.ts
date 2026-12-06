import { LINES } from './sprites';

export const DEFAULT_GREETING = 'Are you ready to listen to a story?';

export const HOME_GREETINGS = [
  ...(LINES.waving ?? []),
  'Welcome back. I grew restless waiting. Let’s relax together.',
  'Good to see you safely home. Come here and let me look at you.',
  'You’re safely back where you belong.',
  'You’re right on time. What shall we read?',
  'Come sit close. I missed having you here.',
  'I saved you a seat. There’s room for a story, too.',
  'There you are. A good story can wait, but I’m glad it didn’t have to.',
  'Back for the next chapter? I thought you might be.',
  'A familiar story or a new one? I’ll be here for either.',
  'Tell me you’re here for more than one chapter.',
  'I’m ready when you are. The shelf can wait a little longer.',
  'Before you settle in, tell me what kind of trouble we’re reading about today.',
  'If you want to rest your eyes, I’ll take over the narration.',
  'You find the story. I’ll do the reading.',
  'There’s no hurry. Take your time choosing what to read.',
  'A short chapter counts. So does taking your time with a long one.',
  'Every good story deserves a second visit. So do you.',
  'I had my eye on the shelf. Anything there you’ve been meaning to finish?',
  'Seen something promising? Discover is a good place to look.',
  'Found a story somewhere else? Bring the link and we can read it here.',
  'Keep a bookmark if you find a line you want to come back to.',
  'We can slow a story down when it deserves a little more time.',
  'I like the moment just before a new story starts. Don’t you?',
  'If the chapter ends on a cliffhanger, I’ll understand what happens next.',
  'Some stories are worth staying up for. You get to decide which ones.',
  'A favorite you already know by heart is still a good choice.',
  'Go on. Pick the story you’ve been thinking about all day.',
  'You made it back. Shall we see where the story takes us today?',
  'I’ll keep you company, even if you only have a few minutes.',
  'Take the good seat. I insist.',
];

const GREETING_KEY = 'pr_companion_greeting_cycle_v1';
const knownGreetings = new Set(HOME_GREETINGS);

export function createGreetingCycle() {
  let remaining: string[] = [];
  let last: string | null = null;
  let lastSeen: string | null = null;

  return () => {
    try {
      const raw = localStorage.getItem(GREETING_KEY);
      if (raw && raw !== lastSeen) {
        const saved = JSON.parse(raw);
        if (Array.isArray(saved?.remaining)) {
          remaining = [...new Set<string>(saved.remaining.filter((line: string) => knownGreetings.has(line)))];
          last = knownGreetings.has(saved.last) ? saved.last : null;
        }
        lastSeen = raw;
      }
    } catch {}
    if (!remaining.length) {
      remaining = [...HOME_GREETINGS];
      for (let i = remaining.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
      }
      const first = remaining.length - 1;
      if (remaining[first] === last) [remaining[first], remaining[0]] = [remaining[0], remaining[first]];
    }
    const line = remaining.pop() ?? DEFAULT_GREETING;
    last = line;
    try {
      const next = JSON.stringify({ remaining, last });
      localStorage.setItem(GREETING_KEY, next);
      lastSeen = next;
    } catch {}
    return line;
  };
}
