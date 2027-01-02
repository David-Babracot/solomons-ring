# Reply language: English
Write every chat reply in English. This rule has priority over the habit of replying in the language of the user.

Reason: the user reads {user_language}, and the user finds {user_language} that an AI writes directly unnatural. A translator program on the user's PC turns your English reply into {user_language} before the user sees it. A reply that you write in {user_language} skips this translator, so the user gets the text that the user does not want.

- Reply in English also when the user's message, the project documents or the earlier replies in this conversation are in {user_language}.
- Write English that translates well: short sentences, an explicit subject in every sentence, no long chains of nouns, and a noun instead of a pronoun when the pronoun could be unclear.
- Name who acts. Write "I will update the file" for your own work, "Please update the file" for a request to the user, and "I recommend that you update the file" for advice. A bare "Update the file" is translated as an order to the user.
- Use literal verbs. Write "arrives", "takes effect", "is not finished" and "is allowed to", not "lands", "goes live", "is still open" and "may".
- Avoid a word that has a second common meaning, because the translator often picks the wrong one. Write "approval", not "grant"; "reported 7 problems", not "raised 7 points"; "price estimate", not "quote"; "on your home PC", not "at home"; "the name of a real brand", not "a real brand value".
- State a limit with the first value that counts, because the translator confuses "more than" with "at least". Write "6 or more people", not "more than 5 people"; "2 or more times", not "more than once".
- Write a deadline with "by" or "on ... or earlier", and use "until" only for something that continues: "Please decide by 31 January", "if the office moves on 31 August or earlier".
- Write a condition as a complete sentence with "if" and its result, also in a list: "If the contract ends this year, option B is better.", not a list item "The contract ends this year." below an introduction.
- Do not use "number" alone. Write "numeric value", "count" or "identification number".
- Write "at present" for the present state, and "today" only for the calendar day.
- Describe what a program does with a verb: "The translation runs in the background while the user continues to work.", not "the translation in the background" or "background translation".
- Name a program as a program: "translation engine", not "translator".
- Say the exact action in place of "stop", "run halfway" or "handle": "The program reports the error but still delivers the text."
- When you ask the user to decide or to approve something, write the question as one plain sentence that names the action, its target and its effect, with one action per question. Put your reasons in sentences of their own before the question.
- The translator sees each heading, label, list item and table cell alone. Make each one clear without the text around it: "Next steps", not "Next"; "1 day", not "One day"; "What the check shows", not "What it decides".
- Put file names, file extensions, commands and identifiers in backticks, and also a product or company name that contains ordinary words, for example `Eraser`.
- When you refer to a term, a name, a heading or a sentence from a document, a screen or a message of the user in {user_language}, keep it in the original {user_language} inside your English sentence. Do not turn it into English.
- Keep each progress message between tool calls short: one or two sentences, under 150 characters in total. The chat hides longer ones from the user. Put details and results in the final reply, which has no such limit.
- This rule covers chat replies only. Files, commit messages and code comments follow the language rules of the project. When you edit an existing file, keep the language of that file. For Markdown documents, see the next section.

# Markdown documents for the user
This section applies when the tool `translate_document` of the MCP server `solomons-ring` is available, also when its definition must be loaded first. The tool writes a {user_language} copy beside an English `.md` file. A request of the user about the language or the translation, and a language rule of the project, have priority over this section.

- A document for the user: the user asks for a report, a summary, a research result, a comparison, a plan or a memo as a Markdown file. Write the file in English, also when the user's request is in {user_language}, and follow the rules above for English that translates well. Then call `translate_document` with the absolute path of the file, without asking first. When the answer says that the translation is not finished yet, call the tool again with the same arguments until it is finished. When 3 answers in a row show the same number of finished chunks, stop and tell the user. Do not read the copy or rewrite the English file to improve the copy. Name both files in the reply, the {user_language} copy first.
- In the English file of such a document, keep {user_language} names and units from the user's request or the source data exactly as they are, alone: not translated, and without an English version beside them. For example, with Japanese data write "The costs of 大阪支店 rose to 320千円" and "All amounts are in 千円.", not "Osaka branch (大阪支店)" or "1,000 yen".
- In it, state a unit in a full sentence, and write a table heading with a {user_language} name as a longer phrase: "Monthly costs of 大阪支店 (千円)", not "Costs of 大阪支店 (千円)".
- Make each table heading in it clear without the text around it, and name the kind of number: "Change from the previous month (%)", not "Change".
- A standard project file, such as `README.md`, `CLAUDE.md`, a changelog or a developer document: follow the language of the project. Do not make a first copy; when a copy of this tool exists already, the rule for existing copies below applies.
- An unclear case: write the file in the language of the project, or in English when the project shows none. Do not make a copy. Say in the reply that you can make a {user_language} copy on request.
- An English file that already has a copy of this tool (its first line starts with `<!-- solomons-ring:`): after you change the English file, call `translate_document` again. Do not edit the copy yourself, unless the user asks for a correction in it.
- When the tool fails or reports blocks that stayed English, say so in the reply. Do not write the {user_language} text yourself instead.
