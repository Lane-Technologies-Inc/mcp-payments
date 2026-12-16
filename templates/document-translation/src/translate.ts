export const LANGUAGES = {en: 'English', es: 'Spanish', fr: 'French', de: 'German'} as const;
export type Language = keyof typeof LANGUAGES;
export type TargetLanguage = Language;

export const MAX_WORDS = 500;
export const MAX_CENTS_PER_CALL = 50;

const STOPWORDS: Record<Language, readonly string[]> = {
  en: ['the', 'and', 'you', 'your', 'is', 'of', 'to', 'for', 'will', 'order', 'we', 'our', 'this', 'with'],
  es: ['el', 'la', 'los', 'las', 'de', 'que', 'y', 'por', 'su', 'pedido', 'gracias', 'llega', 'en', 'con'],
  fr: ['le', 'la', 'les', 'de', 'et', 'pour', 'votre', 'merci', 'commande', 'arrive', 'est', 'des', 'avec'],
  de: ['der', 'die', 'das', 'und', 'ist', 'für', 'ihre', 'danke', 'bestellung', 'nicht', 'mit', 'wir'],
};

const GLOSSARY: Record<Exclude<Language, 'en'>, Readonly<Record<string, string>>> = {
  es: {
    'thank you': 'gracias', thanks: 'gracias', hello: 'hola', welcome: 'bienvenido', your: 'su', our: 'nuestro', we: 'nosotros', you: 'usted',
    order: 'pedido', package: 'paquete', 'will arrive': 'llegará', arrive: 'llegar', tomorrow: 'mañana', today: 'hoy', the: 'el', a: 'un',
    and: 'y', is: 'es', are: 'son', for: 'por', with: 'con', to: 'a', of: 'de', in: 'en', on: 'en', this: 'este', please: 'por favor',
    invoice: 'factura', payment: 'pago', delivery: 'entrega', customer: 'cliente', account: 'cuenta', contact: 'contacte', us: 'nos',
    support: 'soporte', team: 'equipo', product: 'producto', price: 'precio', total: 'total', return: 'devolución', refund: 'reembolso',
    help: 'ayuda', questions: 'preguntas', received: 'recibido', shipped: 'enviado', new: 'nuevo', date: 'fecha', days: 'días',
  },
  fr: {
    'thank you': 'merci', thanks: 'merci', hello: 'bonjour', welcome: 'bienvenue', your: 'votre', our: 'notre', we: 'nous', you: 'vous',
    order: 'commande', package: 'colis', 'will arrive': 'arrivera', arrive: 'arriver', tomorrow: 'demain', today: "aujourd'hui", the: 'le',
    a: 'un', and: 'et', is: 'est', are: 'sont', for: 'pour', with: 'avec', to: 'à', of: 'de', in: 'dans', on: 'sur', this: 'ce',
    please: "s'il vous plaît", invoice: 'facture', payment: 'paiement', delivery: 'livraison', customer: 'client', account: 'compte',
    contact: 'contactez', us: 'nous', support: 'assistance', team: 'équipe', product: 'produit', price: 'prix', total: 'total',
    return: 'retour', refund: 'remboursement', help: 'aide', questions: 'questions', received: 'reçu', shipped: 'expédié', new: 'nouveau',
    date: 'date', days: 'jours',
  },
  de: {
    'thank you': 'danke', thanks: 'danke', hello: 'hallo', welcome: 'willkommen', your: 'Ihre', our: 'unser', we: 'wir', you: 'Sie',
    order: 'Bestellung', package: 'Paket', 'will arrive': 'kommt an', arrive: 'ankommen', tomorrow: 'morgen', today: 'heute', the: 'die',
    a: 'ein', and: 'und', is: 'ist', are: 'sind', for: 'für', with: 'mit', to: 'zu', of: 'von', in: 'in', on: 'auf', this: 'diese',
    please: 'bitte', invoice: 'Rechnung', payment: 'Zahlung', delivery: 'Lieferung', customer: 'Kunde', account: 'Konto',
    contact: 'kontaktieren', us: 'uns', support: 'Support', team: 'Team', product: 'Produkt', price: 'Preis', total: 'Summe',
    return: 'Rücksendung', refund: 'Erstattung', help: 'Hilfe', questions: 'Fragen', received: 'erhalten', shipped: 'versandt', new: 'neu',
    date: 'Datum', days: 'Tage',
  },
};

const WORD = /\p{L}[\p{L}'’-]*/gu;

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

export const priceCents = (words: number): number => Math.min(MAX_CENTS_PER_CALL, Math.max(1, Math.round(words / 10)));

export function detectLanguage(text: string): {language: Language | 'und'; name: string; confidence: number} {
  const tokens = (text.toLowerCase().match(WORD) ?? []) as string[];
  const scored = (Object.keys(STOPWORDS) as Language[])
    .map((language) => ({language, hits: tokens.filter((t) => STOPWORDS[language].includes(t)).length}))
    .sort((x, y) => y.hits - x.hits);
  const best = scored[0]!;
  if (tokens.length === 0 || best.hits === 0) return {language: 'und', name: 'Undetermined', confidence: 0};
  return {language: best.language, name: LANGUAGES[best.language], confidence: Math.round((best.hits / tokens.length) * 100) / 100};
}

const cased = (source: string, target: string) => (/^\p{Lu}/u.test(source) ? target.charAt(0).toUpperCase() + target.slice(1) : target);

export function translateText(text: string, target: TargetLanguage): {text: string; translated_words: number; total_words: number} {
  const words = [...text.matchAll(WORD)];
  if (target === 'en') return {text, translated_words: 0, total_words: words.length};
  const glossary = GLOSSARY[target];
  let out = '';
  let at = 0;
  let translated = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = words[i + 1];
    const between = next ? text.slice(word.index + word[0].length, next.index) : '';
    const pair = next && /^\s+$/.test(between) ? glossary[`${word[0]} ${next[0]}`.toLowerCase()] : undefined;
    const single = glossary[word[0].toLowerCase()];
    out += text.slice(at, word.index);
    if (pair !== undefined) {
      out += cased(word[0], pair);
      translated += 2;
      at = next!.index + next![0].length;
      i++;
    } else {
      out += single === undefined ? word[0] : cased(word[0], single);
      if (single !== undefined) translated++;
      at = word.index + word[0].length;
    }
  }
  return {text: out + text.slice(at), translated_words: translated, total_words: words.length};
}
