/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export const RESEARCH_HANDOFF_BODY = String.raw`
Build a small analysis, check its saved output, and leave enough context for a
collaborator to continue and for an agent to review the work. This example uses
a Python notebook with no extra packages.

## Open your project

1. Open [Projects](/projects) on this site, signing in if prompted.
2. Use **Search for projects** to find a project you can edit. To start
   separately, choose **Create**, give the project a clear name, and choose
   **Create and Open**. See [Create a project](/docs/projects/create-project)
   for choosing the project boundary and initial setup.
3. Open the project and choose **Files**. This example needs a Python 3 Jupyter
   kernel.
4. Use **New** to create a folder named \`research-demo\` in your home folder,
   and open it. Use a different name if it already exists.

The notebook and handoff note below belong in this folder. Substitute your
chosen folder name in the example paths.

## Create and check a small analysis

1. In the folder, open **New** and choose **Notebook**. Name it
   \`analysis.ipynb\`.
2. If the kernel chooser opens, select an available Python 3 kernel, such as
   **Python 3 (ipykernel)**; names depend on the project image. You can change
   it later with **Kernel -> Change Kernel...**.
3. Enter this in a code cell:

~~~python
values = [2, 4, 6, 8]
mean = sum(values) / len(values)
print(f"count={len(values)}")
print(f"mean={mean:.1f}")
~~~

4. Run the cell and check the output:

~~~text
count=4
mean=5.0
~~~

5. Inspect the output itself: a finished execution can still contain an error.
   Choose **File -> Save**.
6. Reload the page and confirm that the cell and its output remain. Copy the
   notebook's address-bar URL for the handoff.

Use the [Jupyter guide](/docs/jupyter/use-jupyter) for kernel setup and larger
notebooks.

## Leave a handoff beside the notebook

Return to the folder in **Files**. Create \`README.md\` with **New**, open it, and
adapt this note:

~~~markdown
# Research handoff

Question: What is the mean of the example measurements?
Inputs: The four values in analysis.ipynb: 2, 4, 6, 8.
Environment: Python 3; no additional packages.
Run: Open analysis.ipynb and run its code cell.
Checked result: count=4 and mean=5.0; saved output survives a page reload.
Next step: Replace the example inputs with agreed research data and rerun.
Notebook link: Paste the complete notebook URL here.
~~~

Choose **File -> Save**. Reload and confirm the note, then copy its address-bar
URL too. Record what you actually checked; for real work,
include the input location or revision, required software, and any unresolved
errors. Saved files preserve work, but do not by themselves demonstrate a
rerun in a newly created environment.

## Bring an agent into the same context

This step is optional. If you use Codex, first
[connect its credentials](/docs/ai/connect-credentials). Open **Agents**, choose
**New agent**, and choose **Codex** in the runtime menu. Check the selected
project, model, and payment source, and enter a bounded request, for example:

~~~text
Read /home/user/research-demo/analysis.ipynb and
/home/user/research-demo/README.md. Explain how the reported mean follows
from the inputs and suggest one additional check. Do not change files or run
commands. Identify anything you cannot verify from the saved contents.
~~~

Choose **Start agent**. Read the answer against the notebook before adding
conclusions to the handoff. See [Use Codex](/docs/ai/codex-chat) for the whole
workflow.

## Give the recipient the right access

1. Open the project's **Settings -> People**.
2. Follow [Add project collaborators](/docs/projects/collaborators). Choose
   **Collaborator** when the person must edit or rerun the analysis, or
   **Viewer** when they only need to read the saved results. For a viewer,
   include the notebook, handoff note, and any supporting files in their
   **Viewer file access** selection; for this example, \`research-demo/\` selects the example folder.
3. After they accept, give them the notebook and README links, the project name,
   and the next step. Put any conclusions a viewer needs in the shared README.

Copying a project or file URL does not grant access. These links open current
project content; they are not frozen copies. Use
[Publish project files](/docs/projects/publish-files) when an unlisted file
share is the access model you want.

## Resume from another browser

Open the saved notebook and README links in a different browser or browser
profile, and sign in with an account that has the required project access.
Confirm the saved output and next step. A collaborator can rerun the cell and
compare its result; a viewer inspects the saved output.

If a link doesn't open the file, look for it in **Files**. If the project is
unavailable to the recipient, check their signed-in account and accepted invitation. If only a
file is unavailable, check the path and the viewer's read policy.

## Preserve research links and ownership

For work cited in a paper or report, retain the source, data, environment notes,
and a verified collaborator who can continue the project. Check each published
link using the access its intended reader will have; an owner's signed-in view
does not prove a public reader can open it. Keep an independent copy of critical
artifacts and recheck links when moving or archiving the project. See
[Publish files](/docs/projects/publish-files) for deliberate public sharing.

## Continue with a complete research workflow

- [Reproduce an analysis in a fresh project](/docs/research/reproduce-analysis).
- [Move a Jupyter or Colab notebook](/docs/research/notebook-migration).
- [Resume an interrupted computation](/docs/research/resume-computation).
- [Share a private research dashboard](/docs/research/private-dashboard).
- [Recover files and environments](/docs/research/recover-work).

`;
