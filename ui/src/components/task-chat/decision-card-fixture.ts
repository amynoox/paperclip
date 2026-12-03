import type { PaperclipQuestionSet } from "@paperclipai/adapter-utils";

/**
 * STUDIO-0133: a big pending decision, shaped and sized like a real one seen on
 * 3 Dec 2026 (a four-section Markdown context, one required single choice with
 * two described options, and a free answer). Names and ids are made up.
 */
export const BIG_DECISION_TITLE = "Decision · First survey of the three build PCs";

export const BIG_DECISION_QUESTION_SET: PaperclipQuestionSet = {
  schema: "paperclip.question_set.v1",
  description: [
    "## 🧭 What this is about",
    "",
    "You are adding three build PCs to the studio fleet. The first survey identifies each machine and shows which kinds of access are already in place, so the next steps can be prepared for each of them without guessing.",
    "",
    "## 📍 Where we are",
    "",
    "The [survey guide](https://example.invalid/survey-guide) explains what to run on each of the three PCs and what to send back. This step only reads the state of the PCs; nothing is changed on them yet, and nothing is installed.",
    "",
    "## ⚖️ What each choice changes",
    "",
    "- **It is done** — The three surveys are posted. I check the access to each PC from the studio and go on preparing the ones that answer.",
    "- **I have a problem** — You send the surveys you have and say where it is stuck. I check the machines that are ready and adapt the next step for the one that blocks.",
    "",
    "## 👉 My advice",
    "",
    "No advice between the two answers. Pick the one that matches what you could survey today; you can add details in the comment.",
  ].join("\n"),
  questions: [
    {
      id: "answer",
      prompt:
        "Could you run the survey on build machines three, four and five? Post the results in a comment so that I can check the remote access on each PC.",
      required: true,
      answerMode: "single_select",
      options: [
        {
          id: "done",
          label: "It is done",
          description:
            "The three surveys are in your comment. I check the access of the three PCs remotely and go on preparing the ones that answer.",
        },
        {
          id: "problem",
          label: "I have a problem",
          description:
            "Put the surveys you have in your comment and say which PC blocks and what you see.\nI check the other machines and give you the next step for that one.",
        },
      ],
      customAnswer: { enabled: true },
    },
  ],
};
