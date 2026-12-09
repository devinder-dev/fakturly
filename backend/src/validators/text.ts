// text.ts — the one rule for free text we print or email on someone's behalf.
//
// Names and addresses — the company's and its customers' — end up in email
// subjects and bodies sent from Fakturly's own domain, on PDFs, and in SIE
// exports (a line-based format, where a line break inside a field starts a
// record of its own). So they are one line of visible text, and nothing
// else:
//
// - control characters (\p{Cc}): line breaks, tabs, NUL;
// - format characters (\p{Cf}): a right-to-left override (U+202E) shows the
//   text after it backwards, so a name can read as something it is not;
//   zero-width spaces make two names look identical;
// - the Unicode line and paragraph separators (\p{Zl}, \p{Zp}), which some
//   programs break lines on;
// - every Default_Ignorable_Code_Point: characters a renderer is told to
//   draw as nothing — the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0),
//   variation selectors (U+FE0F, U+E0100…), U+034F, U+17B4/5, U+180B… A
//   hand-kept list missed six of them (round-7 security audit); the
//   Unicode property is maintained by Unicode;
// - and the blank Braille pattern (U+2800), which prints as nothing yet is
//   not ignorable, so the property does not cover it.
//
// Letters of every script pass: Åkesson, Zoë, Ölçer, 東京.

export const UNREADABLE_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⠀]/u

export const isSingleLine = (text: string) => !UNREADABLE_CHARACTER.test(text)

export const NAME_MUST_BE_READABLE = 'Namnet får inte innehålla radbrytningar, kontrolltecken eller osynliga tecken'
export const ADDRESS_MUST_BE_ONE_LINE =
  'Adressen ska stå på en rad, utan radbrytningar, kontrolltecken eller osynliga tecken'
