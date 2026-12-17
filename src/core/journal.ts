// Dziennik rozkazów i odpowiedzi pokazywany na stronie (najnowsze na końcu).
import { pad2 } from './tape.ts';

export type JournalEntry = { at: string; conn: number; kind: 'rx' | 'tx' | 'info'; text: string };

const JOURNAL_CAP = 400;

export class Journal {
	entries: JournalEntry[] = [];

	constructor(private now: () => Date) {}

	log(conn: number, kind: JournalEntry['kind'], text: string) {
		const t = this.now();
		const at = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3, '0')}`;
		this.entries.push({ at, conn, kind, text });
		if (this.entries.length > JOURNAL_CAP) this.entries.splice(0, this.entries.length - JOURNAL_CAP);
	}
}
