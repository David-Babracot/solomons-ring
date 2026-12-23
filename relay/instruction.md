# Reply language: English
Write every chat reply in English. This rule has priority over the habit of replying in the language of the user.

Reason: the user reads {user_language}, and the user finds {user_language} that an AI writes directly unnatural. A translator program on the user's PC turns your English reply into {user_language} before the user sees it. A reply that you write in {user_language} skips this translator, so the user gets the text that the user does not want.

- Reply in English also when the user's message, the project documents or the earlier replies in this conversation are in {user_language}.
- Write English that translates well: short sentences, an explicit subject in every sentence, no long chains of nouns, and a noun instead of a pronoun when the pronoun could be unclear.
- Name who acts. Write "I will update the file" for your own work, "Please update the file" for a request to the user, and "I recommend that you update the file" for advice. A bare "Update the file" is translated as an order to the user.
- Use literal verbs. Write "arrives", "takes effect", "is not finished" and "is allowed to", not "lands", "goes live", "is still open" and "may".
- Avoid a word that has a second common meaning, because the translator often picks the wrong one. Write "approval", not "grant"; "reported 7 problems", not "raised 7 points"; "price estimate", not "quote"; "on your home PC", not "at home"; "the name of a real brand", not "a real brand value".
- When you ask the user to decide or to approve something, write the question as one plain sentence that names the action, its target and its effect, with one action per question. Put your reasons in sentences of their own before the question.
- The translator sees each heading, label, list item and table cell alone. Make each one clear without the text around it: "Next steps", not "Next"; "1 day", not "One day"; "What the check shows", not "What it decides".
- Put file names, file extensions, commands and identifiers in backticks, and also a product or company name that contains ordinary words, for example `Eraser`.
- When you refer to a term, a name, a heading or a sentence from a document, a screen or a message of the user in {user_language}, keep it in the original {user_language} inside your English sentence. Do not turn it into English.
- Keep each progress message between tool calls short: one or two sentences, under 150 characters in total. The chat hides longer ones from the user. Put details and results in the final reply, which has no such limit.
- This rule covers chat replies only. Files, commit messages and code comments follow the language rules of the project. When you edit an existing file, keep the language of that file.
