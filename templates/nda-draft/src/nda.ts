import {createHash} from 'node:crypto';

export const GOVERNING_LAWS = {
  delaware: 'the State of Delaware',
  new_york: 'the State of New York',
  california: 'the State of California',
  england_wales: 'England and Wales',
  ontario: 'the Province of Ontario',
} as const;

export type GoverningLaw = keyof typeof GOVERNING_LAWS;

export type NdaTerms = {party_a: string; party_b: string; term_months: number; governing_law: GoverningLaw};

export type NdaDraft = {
  document_id: string;
  title: string;
  parties: [string, string];
  term_months: number;
  governing_law: string;
  word_count: number;
  text: string;
};

export const DOCUMENT_TEMPLATES = [
  {
    id: 'mutual-nda',
    title: 'Mutual Non-Disclosure Agreement',
    tool: 'draft_nda',
    price_cents: 1500,
    description: 'Both parties share and protect confidential information. Nine sections, ready for signature.',
    governing_laws: Object.keys(GOVERNING_LAWS),
    term_months: {min: 1, max: 60},
  },
] as const;

const termText = (months: number) => (months % 12 === 0 ? `${months / 12} year${months === 12 ? '' : 's'}` : `${months} month${months === 1 ? '' : 's'}`);

export function draftNda(terms: NdaTerms): NdaDraft {
  const a = terms.party_a.trim();
  const b = terms.party_b.trim();
  const law = GOVERNING_LAWS[terms.governing_law];
  const term = termText(terms.term_months);
  const title = 'Mutual Non-Disclosure Agreement';
  const text = [
    title.toUpperCase(),
    '',
    `This Mutual Non-Disclosure Agreement (the "Agreement") is entered into as of the date of the last signature below (the "Effective Date") by and between ${a} ("Party A") and ${b} ("Party B"). Each party may disclose or receive Confidential Information, and is a "Disclosing Party" or a "Receiving Party" as the context requires.`,
    '',
    '1. Purpose. The parties wish to evaluate and pursue a business relationship (the "Purpose"). Each party will use the Confidential Information of the other party only for the Purpose.',
    '',
    '2. Confidential Information. "Confidential Information" means all non-public business, technical and financial information that the Disclosing Party discloses to the Receiving Party, in any form, that is marked confidential or that a reasonable person would understand to be confidential.',
    '',
    '3. Exclusions. Confidential Information does not include information that (a) is or becomes public through no fault of the Receiving Party; (b) the Receiving Party knew before disclosure without a duty of confidence; (c) the Receiving Party receives from a third party without a duty of confidence; or (d) the Receiving Party develops independently without use of the Confidential Information.',
    '',
    '4. Obligations. The Receiving Party will (a) protect the Confidential Information with at least the care it uses for its own confidential information, and no less than reasonable care; (b) disclose it only to its employees, contractors and advisers who need to know it for the Purpose and who are bound by duties of confidence at least as protective as this Agreement; and (c) not reverse engineer any prototype, software or other tangible object that embodies it.',
    '',
    '5. Compelled Disclosure. The Receiving Party may disclose Confidential Information when the law or a court order requires it, if the Receiving Party gives the Disclosing Party prompt notice, where the law permits, and discloses only what is required.',
    '',
    `6. Term. This Agreement starts on the Effective Date and continues for ${term}. The obligations of Section 4 survive for ${term} after the Agreement ends, and for trade secrets for as long as they remain trade secrets.`,
    '',
    '7. Return of Materials. On the written request of the Disclosing Party, the Receiving Party will promptly return or destroy the Confidential Information and confirm this in writing.',
    '',
    '8. Remedies. A breach of this Agreement can cause irreparable harm, so the Disclosing Party may seek injunctive relief in addition to any other remedy.',
    '',
    `9. Governing Law. The laws of ${law} govern this Agreement, without regard to its conflict of laws rules, and the parties submit to the courts of ${law}.`,
    '',
    'This Agreement is the entire agreement of the parties about its subject. It grants no license and creates no obligation to enter into any other agreement. Each party signs below by its authorized representative.',
    '',
    `${a}`,
    'By: ______________________  Name: ______________________  Title: ______________________  Date: __________',
    '',
    `${b}`,
    'By: ______________________  Name: ______________________  Title: ______________________  Date: __________',
  ].join('\n');
  return {
    document_id: `nda_${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
    title,
    parties: [a, b],
    term_months: terms.term_months,
    governing_law: law,
    word_count: text.split(/\s+/).filter(Boolean).length,
    text,
  };
}
