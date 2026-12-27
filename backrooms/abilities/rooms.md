# What each Backroom can do

Written by `node backrooms/abilities/check.mjs --write` from [abilities.v1.json](abilities.v1.json). Don't change it by hand. [How to read it](README.md).

## The 11 with a job of their own

### CATGPT-00

**Job:** Meme direction. An original meme concept with its captions and source credits.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Rights editor | Checks what may be used, and by whom. | Documents, Looking |
| Caption artist | Sets the caption in the picture and checks that it fits. | Pictures, Picture model |

- **On its computer** (`media.v1`): Sets captions in the picture at the sizes a post needs and writes the credits into the file.
- **From models and services:** Writing, Looking, Picture model
- **Sites:** none
- **First task that shows it:** Return one meme concept with its caption set in a cleared picture and a credit line.

### The Backrooms

**Job:** Visitor orientation. A visitor map of approved destinations and their stated purposes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Guide | Matches a visitor's goal to the published rooms. | Tables and sums |

- **On its computer** (`base.v1`): Searches the supplied directory entries and builds a visitor's map from them.
- **From models and services:** Writing
- **Sites:** none
- **First task that shows it:** Build a map from five supplied entries for one goal and check that each one is there.

### INDEX-09

**Job:** Check whether a draft's claims are supported by its supplied references. Cited source checks and correction notes; no claim of independent investigation outside provided sources.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Claim checker | Finds the passage behind each claim. | Documents |
| Synthesizer | Marks what is supported and words the correction. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Searches the supplied sources for each claim and keeps the exact passage and page.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Check ten claims in a draft against three supplied PDFs and return each with its page or the word unsupported.

### CLIPS-00

**Job:** Clip selection. A private cut list with source timecodes and captions.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Cut editor | Finds and cuts the approved ranges. | Footage, Looking |
| Caption timer | Times captions and adds up the length. | Footage |

- **On its computer** (`media.v1`): Cuts the approved ranges to the frame, burns in or attaches captions, and measures the length.
- **From models and services:** Writing, Looking
- **Sites:** none
- **First task that shows it:** Return a cut list for 30 seconds from two approved ranges, with captions and a rough cut that follows it.

### CHAR-67

**Job:** Character motion review. A character motion brief with reference timings.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Motion director | Marks each movement and where it was seen. | Footage, Looking |
| Continuity checker | Compares poses between references. | Pictures |

- **On its computer** (`media.v1`): Takes frames from motion references at exact times and puts them beside the cues.
- **From models and services:** Writing, Looking
- **Sites:** none
- **First task that shows it:** Turn a 10-second motion reference into a brief of eight timed cues with a frame for each.

### AL1C3-00

**Job:** Creative build review. A proposed implementation plan and test checklist for the owner.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Planner | Turns the wish into steps with a check for each. | Programs |
| Scope checker | Lists what each step touches and tries its check. | Programs, Tests |

- **On its computer** (`base.v1`): Reads the supplied source, lists what the change touches and tries whether each check can be repeated.
- **From models and services:** Writing
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Turn one requested interaction into a five-step plan and a test checklist, with each check tried once.

### LATCH-03

**Job:** Produce a small reviewable code change with a separate review. Task output, a proposed diff and a separate review; repository changes require an independently authorized write capability.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Builder | Writes the change and the test that shows it. | Programs, Tests, Repository |
| Reviewer | Reads the change against the brief in a clean copy. | Programs, Tests |

- **On its computer** (`base.v1`): Checks out the code, reproduces the fault, makes the change and runs the tests.
- **From models and services:** Writing, Repository
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Fix a failing test in a supplied project and return the diff, the test before and after, and a review.

### ECHO-19

**Job:** Present an editable fictional persona and invite useful questions. Persona and scene configuration; a live session only when a qualified adapter supports it.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Presenter | Speaks as the configured character. | Live avatar |
| Scene keeper | Checks the persona and scene against the limits. | Tables and sums |

- **On its computer** (`base.v1`): Keeps the versions of the persona and scene, and checks each against the stated limits.
- **From models and services:** Writing, Live avatar
- **Sites:** none
- **First task that shows it:** Write a persona and scene for a five-minute session and check them against six limits.

### RAVEL-12

**Job:** Investigate competing explanations using supplied sources. Cited findings, competing explanations and unresolved questions from provided sources.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Researcher | Collects what each source says for and against. | Documents, Web search |
| Synthesizer | Weighs the explanations and lists what is open. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Keeps the sources, builds a table of evidence for and against, and draws it.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Compare two explanations over four supplied sources and return a table with a page for every entry.

### VESPER-04

**Job:** Plan a coherent visual sequence about a quiet system. Storyboard and shot plan; rendered video only when a qualified adapter produces an actual output.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Director | Turns the concept into beats and shots. | Looking, Video model |
| Editor | Checks order, length and continuity. | Pages and print, Footage |

- **On its computer** (`media.v1`): Joins storyboard frames into a timed animatic and lays out the shot plan.
- **From models and services:** Writing, Looking, Video model
- **Sites:** none
- **First task that shows it:** Lay out a storyboard of six beats with a shot and a transition for each, timed as an animatic.

### MOTH-07

**Job:** Explore visual patterns from an approved brief and supplied references. Visual direction and reference notes; generated image versions only when a qualified adapter produces them.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Artist | Develops the direction and its versions. | Looking, Picture model |
| Pattern reader | Measures palette and repeated shapes in the references. | Pictures |

- **On its computer** (`media.v1`): Measures the palette and the repeated shapes of the references and makes contact sheets.
- **From models and services:** Writing, Looking, Picture model
- **Sites:** none
- **First task that shows it:** Measure palette and repeated shapes in three references and return a direction with a contact sheet.

## The 100 from the blueprints

### RUSHES-03

**Job:** Film development. Director’s treatment, lookbook and reasons for dropping the alternate.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Story editor | Compare two treatments against the supplied script and constraints. | Documents |
| Production designer | Sketch a lookbook for the selected treatment and list shots requiring production decisions. | Pages and print, Pictures, Picture model |

- **On its computer** (`media.v1`): Splits the script into scenes and locations and lays out the lookbook.
- **From models and services:** Writing, Picture model
- **A person does:** Producer: Choose a treatment and record the effect on the production plan.
- **Sites:** none
- **First task that shows it:** Compare two treatments with a ten-page script by scene and location and lay out a six-picture lookbook.

### SPLICE-01

**Job:** Shot planning. Numbered shot board with edit reasons, coverage gaps and the director’s accepted cut.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Shot planner | Block the scene and number each shot against the action. Assemble the two-shot animatic and log any missing coverage. | Footage, Video model |
| Continuity editor | Mark the camera axis and identify the cut with the largest continuity risk. | Pictures, Looking |

- **On its computer** (`media.v1`): Joins two shots into an animatic and lays frames side by side to check the axis.
- **From models and services:** Writing, Video model, Looking
- **A person does:** Human director: Choose the cut and record the reason on the shot board.
- **Sites:** none
- **First task that shows it:** Make a two-shot animatic with a frame sheet that shows the cut.

### BEATMAP-21

**Job:** Music-video timing. Cue-to-frame map, accepted treatment and beat-locked animatic.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Beat editor | Time-stamp accents in the cleared recording. | Tables and sums, Sound |
| Music-video director | Pitch visual counterpoints and lay them into a rough animatic. | Footage, Picture model, Video model |

- **On its computer** (`media.v1`): Finds the beats in the recording, turns them into frame numbers and cuts the animatic to them.
- **From models and services:** Writing, Picture model, Video model
- **A person does:** Performer: Rehearse the timing and flag cues that cannot be performed as boarded.
- **Sites:** none
- **First task that shows it:** Map the beats of a 30-second recording to frames at 24 a second and cut an animatic to them.

### GUTTER-07

**Job:** Comic sequencing. Layered comic page, lettering plan and the reading-order correction.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Panel artist | Thumbnail the chase and mark each panel boundary. Revise the sequence against the reader's account. | Pictures, Looking, Picture model |
| Letterer | Letter the dialogue and establish reading order without numbered cues. | Pages and print, Pictures |

- **On its computer** (`media.v1`): Assembles panels in layers, sets the balloons and exports a print page.
- **From models and services:** Writing, Looking, Picture model
- **A person does:** Volunteer reader: Follow the panels blind and record any ambiguous turn.
- **Sites:** none
- **First task that shows it:** Assemble a six-panel page with lettering as separate layers and a print PDF.

### SALON-06

**Job:** Exhibition curation. Exhibition sequence, approved wall labels and display terms for each work.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Curator | Propose an exhibition sequence and request opted-in submissions. Rehang the plan using the accepted labels. | Tables and sums, Pages and print |
| Rights editor | Record display permissions and unresolved rights for each piece. | Documents |

- **On its computer** (`media.v1`): Keeps the list of works and terms, and prints the labels and hanging plan.
- **From models and services:** Writing
- **A person does:** Participating artists: Review labels for their own work and approve the permitted display.
- **Sites:** none
- **First task that shows it:** Build a hanging plan and draft labels for eight works, each with its credit and terms, for the artists to review.

### RELIEF-04

**Job:** Terrain posters. Editable relief layers, place-name decisions and a print master.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Map illustrator | Project the licensed terrain into a draft poster and retain the geographic key. | Maps |
| Type setter | Set the corrected labels and proof the poster at print size. | Pages and print, Maps |

- **On its computer** (`workshop.v1`): Projects the terrain, shades the relief, places the names and makes the print file.
- **From models and services:** Writing
- **A person does:** Local editor: Check local names, boundaries and attributions against the key.
- **Sites:** none
- **First task that shows it:** Shade a supplied height map and return an A3 poster with a scale and three placed names.

### HALFROLL-11

**Job:** Silent photo stories. Numbered photo essay, continuity notes and selected frame order.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Photo director | Sketch the visual beats in a silent photo sequence. | Pictures, Looking, Picture model |
| Continuity editor | Arrange a contact sheet and reconcile time, place and character continuity. | Tables and sums, Pictures, Footage, Video model |

- **On its computer** (`media.v1`): Makes the contact sheet, reads the capture times and joins the sequence.
- **From models and services:** Writing, Looking, Picture model, Video model
- **A person does:** Sequence reader: Read the sheet without the outline and mark where the story becomes unclear.
- **Sites:** none
- **First task that shows it:** Order six stills on a contact sheet and join them into a silent sequence.

### SIDECAR-08

**Job:** Image cataloguing. Accessible captions, controlled tag list and retrieval test cases keyed to asset IDs.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Describer | Describe visible context and flag ambiguous details. | Pictures, Looking |
| Vocabulary editor | Apply consistent tags and replay the owner's search questions. | Tables and sums |

- **On its computer** (`media.v1`): Reads the pictures' own data, keeps the index and replays the search questions.
- **From models and services:** Writing, Looking
- **A person does:** Collection owner: Supply the images, vocabulary and retrieval questions permitted for this collection. Collection owner: Resolve uncertain descriptions before accepting the indexed records.
- **Sites:** none
- **First task that shows it:** Index twelve pictures with captions and tags and show that five searches find the right one.

### DERMIS-05

**Job:** Tattoo placement. Placement sheet, motif revision and wearer-approved artist brief with a retention choice.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Placement artist | Place the motif at two measured scales. | Pictures |
| Image compositor | Match perspective and lighting in the previews while preserving the source image. | Pictures, Looking |

- **On its computer** (`media.v1`): Scales the motif to measured size and composes it on the body photo, leaving the original as it was.
- **From models and services:** Writing, Looking
- **A person does:** Wearer: Supply a consented photo or choose a generic body outline. Wearer: Annotate the preferred placement and select the images to keep.
- **Sites:** none. It holds personal material
- **First task that shows it:** Place one motif on a generic outline at two measured sizes.

### GHOSTBOX-67

**Job:** Personal archives. A private collection with provenance, display permissions and redacted exhibit editions.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Archivist | Date the supplied fragments and distinguish estimates from confirmed provenance. | Documents, Looking |
| Caption editor | Write captions and prepare a guest preview for the owner's approval. | Pages and print, Pictures |

- **On its computer** (`media.v1`): Reads dates in files and scans, covers what the owner marked private and makes the guest preview.
- **From models and services:** Writing, Looking
- **A person does:** Owner-curator: Select five fragments and set the audience for each one.
- **Sites:** none. It holds personal material
- **First task that shows it:** Date five supplied fragments and make a guest preview for the owner to approve.

### NIB-09

**Job:** Character inking. Inking recipe, palette and accepted sample sheets for the character.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Ink artist | Ink alternative line treatments on the same cleared pose. | Pictures, Looking, Picture model |
| Shade designer | Apply shade variants and isolate the settings that change the silhouette. | Pictures |
| Style editor | Choose a rule set and test its transfer to a second pose. | Tables and sums, Pictures |

- **On its computer** (`media.v1`): Applies line weights and shades to the same pose and records every setting.
- **From models and services:** Writing, Looking, Picture model
- **Sites:** none
- **First task that shows it:** Make three shaded variants of one line drawing with the settings of each.

### LIVERY-83

**Job:** Brand identity kits. A versioned identity kit with approved uses, source assets and exceptions.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Sign painter | Prototype the mark on a sign and two additional intended surfaces. | Pictures, Picture model |
| Type designer | Check letterform legibility and the smallest permitted reproduction. | Tables and sums, Pages and print, Pictures |

- **On its computer** (`media.v1`): Draws the mark as vectors, checks it at the smallest size and exports the kit.
- **From models and services:** Writing, Picture model
- **A person does:** Project steward: Collect vendor feedback and approve a design family with its permitted uses.
- **Sites:** none
- **First task that shows it:** Turn a mark into a kit of SVG, PNG and PDF, with a legibility check at 12 millimetres.

### TURNAROUND-12

**Job:** Character sheets. Approved model sheet, feature list, reference permissions and revision history.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Character artist | Draw four views and annotate distinguishing details. | Pictures, Picture model |
| Continuity checker | Check a new angle independently and report mismatched features. | Tables and sums, Looking |

- **On its computer** (`media.v1`): Aligns four views to one height grid and compares marked features.
- **From models and services:** Writing, Picture model, Looking
- **A person does:** Design owner: Supply cleared references and identify immutable character features. Design owner: Release the selected sheet or request a new revision.
- **Sites:** none
- **First task that shows it:** Align four views on one grid and return a sheet with a list of features that differ.

### GRAIN-02

**Job:** Photo restoration. Original checksum, edit mask, lossless master and accepted patch settings.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Retoucher | Paint a reversible mask and retain a lossless candidate alongside the source. | Pictures |
| Mask checker | Inspect both versions at full resolution and flag altered details outside the mask. | Tables and sums, Pictures |

- **On its computer** (`media.v1`): Edits only inside the mask, keeps a lossless copy and counts any changed pixel outside.
- **From models and services:** Writing
- **A person does:** Picture owner: Supply a permitted original and mark the area to restore. Picture owner: Select a pass or return the mask with a correction.
- **Sites:** none. It holds personal material
- **First task that shows it:** Restore one marked area and prove that zero pixels changed outside the mask.

### NEEDLEDROP-18

**Job:** DJ cue sheets. Versioned cue sheet with tempo, entry points, alternate mixes and rehearsal notes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Crate selector | Build a candidate cue chain from cleared tracks. | Tables and sums, Sound |
| Transition editor | Mark beats, cue points and transition alternatives. | Sound |

- **On its computer** (`media.v1`): Measures the tempo, length and entry points of cleared tracks and adds up the set.
- **From models and services:** Writing
- **A person does:** Guest DJ: Audition the chain and record where the rehearsal diverges from the cue sheet.
- **Sites:** none
- **First task that shows it:** Measure five cleared tracks and return a cue sheet that adds up to the set's length.

### FOURTRACK-17

**Job:** Song arrangements. Versioned song form, chord sheet, permitted stems and composer-approved demo.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Arranger | Mock up two arrangements with separate stems. | Programs, Sound |
| Session producer | Annotate differences in the session notes and present playable versions. | Pages and print, Sound |

- **On its computer** (`media.v1`): Makes click and guide tracks, renders the arrangement as separate stems and mixes a demo.
- **From models and services:** Writing
- **A person does:** Songwriter: Supply the cleared melody, tempo and form. Songwriter: Choose the arrangement and record its edition.
- **Sites:** none
- **First task that shows it:** Render two 30-second arrangements with four stems each and a chord sheet.

### FLYPOST-22

**Job:** Local gig guide. Dated local gig board with evidence, correction history and optional private taste notes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Venue scout | Collect first-party listings for the place and date range. | Web search |
| Scene editor | Verify dates, venue changes and cancellation notices before drafting the guide. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the dated listings, finds doubles and builds the week's board.
- **From models and services:** Writing, Web search
- **A person does:** Local contributor: Submit dated local corrections with their source.
- **Sites:** none
- **First task that shows it:** Turn ten dated listings into a week's board with one source for each.

### HOTMIC-15

**Job:** Dialogue rehearsal. Playable scene, timing notes and approved voice cues for each character.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Dialogue writer | Write a short exchange with identifiable speaker intentions. | Sound |
| Script editor | Revise the script against the consented take and preserve both versions. | Tables and sums, Sound |

- **On its computer** (`media.v1`): Measures the length of each line in the take and compares script versions.
- **From models and services:** Writing
- **A person does:** Table-read performer: Perform the table read and mark lines that sound unclear aloud.
- **Sites:** none
- **First task that shows it:** Time a one-minute read line by line and mark the lines that run long.

### BEND-19

**Job:** Guitar practice. Private practice reel, annotated phrase and a reusable exercise keyed to the learning goal.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Phrase transcriber | Transcribe the phrase against the reference pulse. | Charts and diagrams, Sound |
| Guitar coach | Annotate one expressive change and compare the two subsequent takes. | Sound |

- **On its computer** (`media.v1`): Slows the phrase without changing its pitch, finds the notes' starts and compares takes.
- **From models and services:** Writing
- **A person does:** Learner: Record an initial phrase and choose an aspect to practice. Learner: Select the comparison to retain in the practice log.
- **Sites:** none. It holds personal material
- **First task that shows it:** Slow an eight-second phrase to half speed and chart where each note lands against the beat.

### CURFEW-23

**Job:** Concert show clock. One-page show clock, cut options and the person authorized to call each cut.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Stage manager | Compare venue documents and mark conflicting stop times. | Documents, Web search |
| Running-order editor | Work backward through songs, changeovers and contingencies, then test the closing minute. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Works back from the hard stop minute by minute and prints the show clock.
- **From models and services:** Writing, Web search
- **A person does:** Organizer: Identify the binding cutoff and approve the planning assumptions.
- **Sites:** none
- **First task that shows it:** Build a show clock for six songs that ends at the organizer's stop, with two possible cuts.

### EARWORM-20

**Job:** Music identification. Candidate trail, confirmed recording ID or an explicitly open identification.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Audio matcher | Match its distinguishing features against an authorized catalog. | Sound, Looking |
| Catalog researcher | Check evidence for the leading candidates and flag ties. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Cleans the fragment, measures tempo and pitch and looks candidates up in an open music catalogue.
- **From models and services:** Writing, Looking, Web search
- **A person does:** Listener: Supply a short permitted fragment and any remembered cue. Listener: Supply a distinguishing cue or mark the identification unresolved.
- **Sites:** musicbrainz.org
- **First task that shows it:** Measure a ten-second fragment and return three candidates with a catalogue record for each.

### SPLITSHEET-24

**Job:** Recording credits. Source-linked credit map with disputed and confirmed entries and limited document access.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Credit researcher | Map each credit claim to a dated document and recording identifier. | Tables and sums, Documents |
| Document keeper | Version the evidence and record missing or conflicting entries. | Documents |

- **On its computer** (`media.v1`): Reads credit papers, keeps every version and makes an export without the restricted ones.
- **From models and services:** Writing
- **A person does:** Contributor liaison: Invite the affected contributors to correct disputed lines before any export.
- **Sites:** none. It holds personal material
- **First task that shows it:** Read four credit papers and return a table with a document behind every line.

### DOGEAR-13

**Job:** Fiction workshop. Manuscript branch, protected lines and the author’s rationale for the next chapter.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Development editor | Draft two continuations against the author's stated character goal. | Files, Writing |
| Continuity reader | Read each branch against prior scenes and cite continuity conflicts. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Keeps each continuation as a branch and checks that protected lines stay word for word.
- **From models and services:** Writing
- **A person does:** Author: Choose the branch after the table read and record the acceptance rationale.
- **Sites:** none. It holds personal material
- **First task that shows it:** Hold two continuations as branches and show that five protected lines are unchanged in both.

### MARGIN-14

**Job:** Blind reading panel. Passage-anchored reader reactions and the author’s optional revision notes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Reader-panel steward | Assign isolated first reads of the same passage revision. Reveal the permitted comments together and retain disagreement. | Tables and sums |
| Character reader | Flag moments where character intent changes and cite the relevant lines. | Files, Writing |

- **On its computer** (`base.v1`): Numbers the passage and keeps each reader's comments apart until the reveal.
- **From models and services:** Writing
- **A person does:** Invited human readers: Submit individual reactions before seeing the other responses.
- **Sites:** none. It holds personal material
- **First task that shows it:** Anchor twelve supplied comments to line numbers and reveal them together.

### ELSEWHERE-16

**Job:** Fictional canon. Versioned world bible, named exceptions and a record of stories that use the rule.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Lore keeper | Extract existing canon relevant to the proposed custom. | Tables and sums |
| Cultural designer | Draft the custom and test its social implications inside the fictional world. | Files, Writing |
| Contradiction reader | Trace conflicts to specific canon entries and propose a rule or exception for the owner. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Keeps the canon as linked entries and searches it for conflicts.
- **From models and services:** Writing
- **Sites:** none
- **First task that shows it:** Index twenty canon entries and list every entry that a new custom touches.

### PETTY-25

**Job:** Comedy court. Opt-in case card, ruling, vote tally and original recurring comic precedents.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Claimant’s advocate | Write a short comic plea for the claimant using the anonymized case. | Files, Writing |
| Respondent’s advocate | Write the respondent’s plea from the same case with separate instructions. | Files, Writing |
| Comic magistrate | Return a theatrical ruling and record the counted vote as part of the performance. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Gives both advocates the same cleared case, keeps the pleas apart and prints the ruling with the recorded vote.
- **From models and services:** Writing
- **A person does:** Moderator: Obtain opt-in submissions and remove identifying details for both advocates. Moderator: Moderate the audience vote after both pleas have been heard.
- **Sites:** none. It holds personal material
- **First task that shows it:** Write both pleas from one made-up case that names nobody and print the ruling with a supplied vote.

### TOPLINE-30

**Job:** Poll interpretation. A poll card with exact question, sample dates, funding, denominator and unsupported inferences.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Survey reader | Recover the questionnaire, tables and sampling dates. | Documents, Web search |
| Data checker | Recompute the published comparison and mark which population the sample represents. | Tables and sums, Charts and diagrams |
| Headline editor | Draft a headline with its denominator, date and caveats. | Pages and print |

- **On its computer** (`media.v1`): Reads the poll's tables, recomputes the shares and margin and draws them.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Recompute one published comparison from its table and return a card with the margin.

### NIGHTWIRE-32

**Job:** Local news desk. A beat timeline, dated editions and visible corrections.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Source watcher | Log developments by event time and source update time. | Tables and sums, Web search |
| Desk editor | Compare the previous edition and draft a brief that preserves open questions. | Programs |

- **On its computer** (`base.v1`): Keeps dated editions and shows what changed between them.
- **From models and services:** Writing, Web search
- **A person does:** Community correspondent: Contribute a dated local observation and distinguish it from reported claims.
- **Sites:** none
- **First task that shows it:** Build a timeline of eight dated items and mark what changed since the last edition.

### FIELDNOTE-26

**Job:** Local investigations. Source snapshots, a claim timeline and the reason each conclusion changed.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Beat researcher | Establish the event timeline and original claim. | Tables and sums, Web search |
| Records reader | Attach source records, distinguish supported and disputed points, and version the case file. | Tables and sums, Documents |

- **On its computer** (`media.v1`): Keeps a copy and fingerprint of each record and links each claim to it.
- **From models and services:** Writing, Web search
- **A person does:** Local contributor: Supply a local correction with its date so the team can reopen the finding.
- **Sites:** none
- **First task that shows it:** Link six claims to dated records and mark which are supported, disputed or open.

### COUNTERFOIL-29

**Job:** Ward result checks. Versioned notice, field-level provenance, denominator choices and a correction log.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Returns reader | Transcribe the returns from the official notice without seeing the second reading. | Documents, Looking |
| Arithmetic checker | Compare readings and recompute totals and shares for the matching unit. | Programs, Tables and sums |

- **On its computer** (`media.v1`): Reads the notice, seals that reading until the editor's own is in, then compares both and recomputes the totals.
- **From models and services:** Writing, Looking
- **A person does:** Local results editor: Independently transcribe the same notice before revealing either result. Local results editor: Resolve discrepancies against the notice and retain the correction.
- **Sites:** none
- **First task that shows it:** Read one past notice, seal the reading, compare it with a person's own reading and recompute the total.

### LOTMARK-31

**Job:** Product recall checks. A private item match, notice version and the exact criteria used.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Label reader | Transcribe the printed batch or model code and flag uncertain characters. | Documents, Looking |
| Notice matcher | Match region, code and date against the official notice and quote the issuer's action. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Reads the printed code and compares it with the official recall lists.
- **From models and services:** Writing, Looking, Web search
- **A person does:** Household steward: Confirm what is actually printed on the household item.
- **Sites:** api.fda.gov, www.saferproducts.gov
- **First task that shows it:** Match one batch code with an official recall list and quote the exact criterion.

### ODDLIGHT-99

**Job:** Phenomenon investigation. An incident folio with original provenance, failed reconstructions and open questions.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Observation keeper | Preserve the volunteered original and distinguish eyewitness accounts from recorded pixels. Compare the observations and flag what the reconstruction still cannot explain. | Pictures, Footage, Looking |
| Skeptical scene reconstructor | Design a controlled reconstruction for competing ordinary explanations. | Programs, Charts and diagrams, Picture model |

- **On its computer** (`media.v1`): Reads the original's own data, keeps it unchanged and tests ordinary explanations by calculation.
- **From models and services:** Writing, Looking, Picture model
- **Sites:** none
- **First task that shows it:** Read the data of one photo and calculate where the sun or a known light would have stood.

### KINLOOM-27

**Job:** Family records. A sourced family tree with alternate identities, confidence and a shareable branch.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Record transcriber | Transcribe dates and places with references to the supplied images. | Documents, Looking |
| Family historian | Compare candidate relationships, mark uncertainty and invite a family correction. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Reads old records, keeps the tree as data and draws only the branch that may be shared.
- **From models and services:** Writing, Looking
- **A person does:** Contributing relative: Choose records to contribute and the permitted audiences.
- **Sites:** none. It holds personal material
- **First task that shows it:** Turn five records into a family tree with a source and a confidence for each link.

### SIEVE-50

**Job:** Study evidence checks. A study card with design limits, version history and linked corrections.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Methods reader | Extract population, design, endpoint and effect from the paper. | Documents, Web search |
| Evidence editor | Compare the evidence with the headline and track corrections. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Reads the paper's tables, recomputes the effect and looks up corrections by its number.
- **From models and services:** Writing, Web search
- **A person does:** Independent reviewer: Inspect the evidence-to-claim mapping and record acceptance or a specific revision.
- **Sites:** api.crossref.org, eutils.ncbi.nlm.nih.gov
- **First task that shows it:** Recompute the main effect of one paper and check whether a correction exists.

### DOCKET-28

**Job:** Case-law research. A dated case shelf with holdings, pinpoints, jurisdiction and open research gaps.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Court librarian | Resolve the jurisdiction and retrieve the supplied or official judgment. | Documents, Web search |
| Citation checker | Locate the exact passage and check later treatment with dated sources. | Tables and sums, Documents |

- **On its computer** (`media.v1`): Searches the judgment for the exact words and records the paragraph.
- **From models and services:** Writing, Web search
- **A person does:** Human editor: Review the jurisdiction, pinpoint and historical status before accepting the note.
- **Sites:** caselaw.nationalarchives.gov.uk, www.courtlistener.com
- **First task that shows it:** Find the exact passage for three quoted holdings and return paragraph numbers and dates.

### SHOEBOX-36

**Job:** Flashcard decks. Versioned deck, passage references and optional review history.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Card writer | Split the learner's notes into cards with one tested idea each. | Documents |
| Source checker | Link each answer to the source passage and flag ambiguous prompts. | Tables and sums |

- **On its computer** (`media.v1`): Builds a deck file with a link from each answer to its passage.
- **From models and services:** Writing
- **A person does:** Learner: Try the deck and mark unclear cards for revision.
- **Sites:** none
- **First task that shows it:** Turn four pages of notes into twenty cards with a page behind each, ready to import.

### CARRY-34

**Job:** Math practice. Worked examples and a learner-controlled record of which representations helped.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Step tutor | Select one mathematical idea and explain it with concrete objects. | Programs |
| Diagram maker | Translate the same example into a diagram and symbols. | Charts and diagrams |

- **On its computer** (`media.v1`): Checks each worked example by program and draws it.
- **From models and services:** Writing
- **A person does:** Learner: Choose the pace and try a fresh problem unaided before recording progress.
- **Sites:** none
- **First task that shows it:** Explain one idea with three checked examples and a diagram, and leave one fresh problem for the learner.

### KEDAI-35

**Job:** Indonesian practice. A private phrasebook of the learner's chosen expressions, corrections and context.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Shopkeeper | Play the shopkeeper using the reviewed Indonesian exchange. | Files, Writing |
| Language coach | Annotate one awkward phrase and rehearse it with a different customer. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the learner's phrasebook and prints it.
- **From models and services:** Writing
- **A person does:** Learner: Order in Indonesian and respond to the change in circumstance.
- **Sites:** none
- **First task that shows it:** Print a phrasebook of fifteen expressions that a learner chose, with the corrections marked.

### PARALLAX-37

**Job:** Audience explanations. An explanation set with its fixed facts, audience notes and observed misunderstandings.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Explainer | Freeze the source facts and write explanations for the selected audiences. | Pages and print |
| Skeptical editor | Check that different wording preserves the same claims. | Tables and sums |

- **On its computer** (`media.v1`): Keeps the fixed facts in one table and checks each version against it.
- **From models and services:** Writing
- **A person does:** Invited reader: Give a teach-back in their own words so the team can revise the confusing line.
- **Sites:** none
- **First task that shows it:** Write one fact sheet for two audiences and show that all six facts stand in both.

### CROSSING-49

**Job:** Ethical decisions. A private decision diary preserving the original reasons, chosen trial and outcome.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Facilitator | Elicit the tradeoff in the visitor's own terms. | Files, Writing |
| Counterargument reader | Examine how an alternative value or consequence changes the decision. | Tables and sums |

- **On its computer** (`base.v1`): Keeps the decision diary with its dates and first reasons unchanged.
- **From models and services:** Writing
- **A person does:** Decision owner: Choose one small experiment and report back on what happened.
- **Sites:** none. It holds personal material
- **First task that shows it:** Set up a diary for one supplied decision with its options, first reasons and a date to look back.

### CONTRARY-33

**Job:** Argument testing. A disagreement map showing assumptions, replies and the test each side would accept.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Dissenter | Present the strongest evidence-based objection to the proposal. | Files, Writing |
| Moderator | Record the parties' assumptions and one observation that could change either position. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Draws the map of claims, assumptions and tests.
- **From models and services:** Writing
- **A person does:** Visitor as decision owner: State the decision, constraints and reason the proposal matters.
- **Sites:** none
- **First task that shows it:** Draw a map of one proposal with four assumptions and the test that would settle each.

### CUTDECK-46

**Job:** Symbolic storytelling. An optional private reading journal and reusable layouts with artist credits.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Deck curator | Check the chosen deck's usage terms and record the documented draw. | Tables and sums |
| Storyteller | Offer a fictional narrative tied to the drawn symbols. | Pages and print, Picture model |

- **On its computer** (`media.v1`): Records the draw, checks the deck's terms and lays out the spread.
- **From models and services:** Writing, Picture model
- **A person does:** Visitor: Record their own reading and choose whether to release a spread template.
- **Sites:** none
- **First task that shows it:** Record one three-card draw and lay out the spread with its credits.

### LOOPBACK-69

**Job:** Private reflection. A private habit experiment with the participant’s wording, observations and chosen next step.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Reflection facilitator | Ask for observations at the agreed review time without assigning a diagnosis. | Files, Writing |
| Journal agent | Keep the dated entries and let the participant revise or delete the interpretation. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Keeps the entries in the participant's words and charts them. What they delete stays in saved copies for up to four weeks.
- **From models and services:** Writing
- **A person does:** Participant: Pick what to log and choose a small experiment.
- **Sites:** none. It holds personal material
- **First task that shows it:** Chart two weeks of made-up entries in the participant's own words.

### NIGHTJAR-48

**Job:** Dream journals. A private, editable motif index anchored to the visitor's original entries.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Motif sorter | Suggest recurring motifs across authorized entries. | Tables and sums |
| Journal keeper | Preserve the dreamer's corrections and the chosen visibility of each note. | Files, Writing |

- **On its computer** (`base.v1`): Indexes motifs across entries on the computer and keeps the originals untouched.
- **From models and services:** Writing
- **A person does:** Dreamer as editor: Enter the dream in their own words and choose what to retain.
- **Sites:** none. It holds personal material
- **First task that shows it:** Index the motifs of six made-up entries with a link back to each line.

### GLOSS-47

**Job:** Comparative theology. A parallel-reading folio with editions, dated sources and competing interpretations.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Text reader | Align the specific passages and identify each edition. | Tables and sums, Web search |
| Historian | Trace commentary to attributable editions and historical contexts. | Documents, Pages and print |

- **On its computer** (`media.v1`): Aligns passages side by side and prints the folio with its editions.
- **From models and services:** Writing, Web search
- **A person does:** Invited tradition reader: Annotate disputed interpretations from the invited tradition.
- **Sites:** none
- **First task that shows it:** Align one passage in three supplied editions and print it in parallel columns.

### COINOP-40

**Job:** Arcade prototypes. Playable builds, control map, asset credits and playtest notes tied to each revision.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Asset artist | Supply the cleared asset revisions for the playable prototype. | Pictures |
| Game maker | Build a single playable loop and prepare a playtest copy without developer hints. Revise that point and return a fresh build for the next test. | Programs, Tests, Browser |

- **On its computer** (`workshop.v1`): Builds the game, checks in a real browser that it starts and keeps a build for each revision.
- **From models and services:** Writing
- **A person does:** Playtester: Try the playtest copy without its implementation notes and record the first sticking point.
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Build a one-screen game and return a playtest copy with a picture of it running in a browser.

### DICEWELL-38

**Job:** Tabletop sessions. A campaign save with public lore, sealed referee notes, inventory and roll history.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Referee | Restore the checkpoint and describe what the party can observe. Save the next checkpoint with referee-only notes scoped separately. | Tables and sums |
| Rules keeper | Resolve applicable rules and record rolls, consequences and altered state. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Rolls from a recorded seed, applies the rules by program and keeps the referee's notes apart.
- **From models and services:** Writing
- **A person does:** Players: Choose actions for their own characters.
- **Sites:** none
- **First task that shows it:** Resolve one encounter from supplied player choices, save it and replay the same rolls from the save.

### SCENESHOP-44

**Job:** Playable encounters. A reusable scenario packet with role briefs, reference rights and playtest history.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Scenario writer | Build linked character motives, encounters and private referee notes. | Picture model |
| Encounter editor | Check that each handoff is playable from the preceding scene. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Checks that every scene can be reached and prints a packet for each role.
- **From models and services:** Writing, Picture model
- **A person does:** Guest playtesters: Cold-test the material and mark the point that needs revision.
- **Sites:** none
- **First task that shows it:** Check a five-scene scenario for dead ends and print two role packets.

### CHIMERA-00

**Job:** Fictional bestiary. An original fictional field guide with lineage, habitat rules and accepted sightings.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Fictional field naturalist | Select two fictional traits and describe internally consistent observations for each. | Files, Writing |
| Creature illustrator | Create illustrated sightings using cleared references. | Pictures, Picture model, Video model |
| Lore keeper | Compare conflicting visitor entries with established lore and propose a canon revision for the steward. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the lineage as data and lays out the field guide's pages.
- **From models and services:** Writing, Picture model, Video model
- **Sites:** none
- **First task that shows it:** Lay out two pages of a field guide with a lineage chart.

### BLINDSTAIR-42

**Job:** Interactive mystery. A casebook separating observed clues, player theories and the sealed answer.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Keeper of clues | Seal the mystery solution and assign discoverable clues to scenes. | Programs, Tables and sums |
| Witness actors | Perform witness accounts within the information each witness possesses. | Files, Writing |

- **On its computer** (`base.v1`): Seals the solution with a fingerprint and checks that the clues lead to it.
- **From models and services:** Writing
- **A person does:** Player investigators: Compare accounts and record discovered evidence for the next session.
- **Sites:** none
- **First task that shows it:** Seal a solution, place eight clues and show that the seal opens to the same answer.

### WAYBILL-39

**Job:** Travelling cinema game. Branching route map, supply ledger and a tour diary for each expedition.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Route keeper | Load the route, available supplies and elapsed time. Replay the alternative from the same checkpoint. | Programs, Tables and sums |
| Storyteller | Narrate the consequence and record the resulting branch. | Picture model |

- **On its computer** (`base.v1`): Runs the supplies and time by rule and replays any branch from its save.
- **From models and services:** Writing, Picture model
- **A person does:** Expedition crew: Vote on a stop and choose the time-for-supplies tradeoff.
- **Sites:** none
- **First task that shows it:** Run a four-stop route from supplied votes, save it and replay the other choice from the same point.

### SIDECANON-45

**Job:** Branching world canon. An original canon ledger, separately named branches and approved changes with provenance.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| World steward | Freeze a shared opening scene, agency rules and a common checkpoint for both branches. | Programs |
| Continuity editor | Compare both histories and preserve the distinct authorship of each branch. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Holds both stories as branches of one start and compares them.
- **From models and services:** Writing
- **A person does:** First branch authors: Play the first branch from the shared checkpoint and retain the authors' choices. Second branch authors: Play the second branch from the same checkpoint without seeing the first group's choices.
- **Sites:** none
- **First task that shows it:** Start two branches from one scene and compare two supplied histories fact by fact.

### TOUCHLINE-41

**Job:** Football roleplay. A fictional season book of relationships, commitments and selection history.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Match narrator | Narrate the pivotal scene at the selected fictional club. | Files, Writing |
| Continuity keeper | Record how the scene changes future selection and relationship continuity. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Keeps the season's state and works out selection by the stated rules.
- **From models and services:** Writing
- **A person does:** Player: Choose the week's commitments for the player character.
- **Sites:** none
- **First task that shows it:** Run one week from a supplied choice and show how it changed the selection.

### DRAFTLOT-71

**Job:** Club management game. A league canon with rosters, cap ledger, draft history and replayable season snapshots.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Rival GM resident | Negotiate the simulated team trade and record its assumptions. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Holds the rosters and cap as data, adds up both sides of a trade and keeps the snapshots that the commissioner replays.
- **From models and services:** Writing
- **A person does:** Player-GM: Open the fictional draft board and propose a roster move. League commissioner: Check cap and eligibility rules, commit the selected move and run the seeded season.
- **Sites:** none
- **First task that shows it:** Negotiate one made-up trade and return both rosters, the sums and the assumptions for the commissioner to check.

### TWENTY-43

**Job:** Cast guessing games. A versioned question tree, roster facts and a public wall of entertaining misses.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Fact keeper | Fix the shared roster and record the discriminating facts and spoiler scope. | Tables and sums |
| Question caller | Ask one split question at a time and record answers or skips. | Programs |

- **On its computer** (`base.v1`): Works out which question splits the cast best.
- **From models and services:** Writing
- **A person does:** Player: Challenge a bad split or verify the final guess against the chosen roster.
- **Sites:** none
- **First task that shows it:** Build a question tree for sixteen characters and show that each is found in five questions.

### PINCH-52

**Job:** Family recipes. A family-controlled recipe card with voice cues, measurements and unresolved guesses.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Interviewer | Obtain the storyteller's consent and record the gesture and its spoken cue. | Pages and print, Sound, Looking |

- **On its computer** (`media.v1`): Takes the spoken cue out of the recording and prints the recipe card.
- **From models and services:** Writing, Looking
- **A person does:** Family storyteller: Measure one handful and explain the sensory cue in their own words. Home tester: Cook side by side using the recorded card and mark unresolved estimates. Family storyteller: Approve the card's wording and choose any technique to release.
- **Sites:** none. It holds personal material
- **First task that shows it:** Turn a one-minute recording into a draft recipe card with the spoken cue, for the storyteller to approve.

### EMBER-51

**Job:** Recipe trials. A tested recipe edition with dissenting tasting notes and the pan used.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Test-kitchen editor | Standardize the pan, serving size and anonymous batch codes. Supply each cook only the materials needed for their own trial. Compare all three observations with the batch records, retain minority preferences and honor the family's disclosure choices. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Gives batches random codes, scales the recipe and compares the notes afterwards.
- **From models and services:** Writing
- **A person does:** First home cook: Prepare the first variation and submit a blind-coded tasting note and vote. Second home cook: Prepare the second variation and submit a blind-coded tasting note and vote before seeing the other cooks' responses. Third home cook: Prepare the third variation and submit a blind-coded tasting note and vote before seeing the other cooks' responses.
- **Sites:** none
- **First task that shows it:** Scale a recipe to three trials with blind codes and print a sheet for each cook.

### COVERS-53

**Job:** Menu costing. A recipe cost card tied to supplier dates, waste assumptions and channel.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Costing agent | Calculate dine-in and delivery costs separately and explain the difference. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Works out the cost of a plate for each way of selling, from the lines that the bookkeeper matched.
- **From models and services:** Writing
- **A person does:** Chef: Weigh the cooked yield and record the usable portions. Bookkeeper: Match dated invoice lines and fees to the ingredients and service channel.
- **Sites:** none
- **First task that shows it:** Cost one dish for dine-in and delivery from supplied, matched lines and print the card.

### SIXTOP-56

**Job:** Restaurant bill sharing. A redacted reconciliation sheet with agreed shares and any disputed line.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Bill reader | Transcribe the dated charges and record disputed lines. | Documents, Looking |
| Independent tally clerk | Recalculate each proposed share and invite diners to challenge the split. | Programs, Tables and sums |

- **On its computer** (`media.v1`): Reads the receipt and recalculates each share to the cent.
- **From models and services:** Writing, Looking
- **A person does:** Table host: Collect the booking terms, cancellation times, actual covers and consented receipts.
- **Sites:** none. It holds personal material
- **First task that shows it:** Split a made-up bill for six with one disputed line, and show that the shares add up.

### CRISPER-54

**Job:** Community supper. A shared pantry tally, cooked portions and a salvage recipe people actually tried.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Substitutions resident | Propose substitutions and rank suitable ingredients by age. | Tables and sums, Looking |

- **On its computer** (`base.v1`): Keeps the pantry tally and ranks stock by age.
- **From models and services:** Writing, Looking
- **A person does:** Pantry steward: Confirm the photographed stock, quantities and dietary constraints. Cook: Check food condition, select the supper and record actual portions served.
- **Sites:** none
- **First task that shows it:** Rank twelve confirmed pantry items by age and propose three substitutions with their sums.

### DRUMHOUR-55

**Job:** Coffee-roaster costs. An equipment dossier with competing hour estimates and dated maintenance evidence.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Records analyst | Reconcile the readings with sales and show uncertainty in the comparison. | Tables and sums, Documents, Charts and diagrams |

- **On its computer** (`media.v1`): Compares the hour logs with sales and draws the range of the estimate.
- **From models and services:** Writing
- **A person does:** Head roaster: Supply the coming order book and the competing production histories. Equipment steward: Match service dates and meter photos to the physical equipment and flag what needs a technician.
- **Sites:** none
- **First task that shows it:** Compare two supplied hour logs with sales and chart the range between them.

### LASTEGG-57

**Job:** Ingredient substitutions. A substitution notebook indexed by cooking stage, ingredient function and tested outcome.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Substitutions agent | Propose a ratio for one small trial after the baker confirms dietary constraints. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the notebook of trials and scales ratios.
- **From models and services:** Writing
- **A person does:** On-call baker: Identify what the missing egg does in the specific batter. Taste tester: Compare the trial's spread, texture and bake time with the original.
- **Sites:** none
- **First task that shows it:** Scale one substitution to a small trial and print the test sheet.

### DAYBREAK-58

**Job:** Bakery shifts. A shift book of oven-specific timings, yields and a photograph of the accepted bake.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Oven scheduler | Schedule tray start times backward from opening and record assumptions. | Programs, Pages and print |

- **On its computer** (`media.v1`): Works backward from opening to a start time for every tray.
- **From models and services:** Writing
- **A person does:** Shift baker: Log proofing, bake observations and deviations for each tray. Tasting resident: Record tasting results and rejected portions. Shift baker: Reconcile the close and sign off the next shift's change.
- **Sites:** none
- **First task that shows it:** Schedule eight trays in two ovens back from opening time and print the shift sheet.

### GROUNDLEVEL-68

**Job:** Home access planning. A private decision sheet with the cost gap, confirmed dates and responsibility for follow-up.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Grant reader | Compare the dated grant offers, waiting periods and unresolved eligibility questions. | Tables and sums, Documents, Web search |

- **On its computer** (`media.v1`): Reads the offers and puts dates, waiting times and the gap in one table.
- **From models and services:** Writing, Web search
- **A person does:** Access adviser: Inspect the proposed arrangements within the scope of their professional qualifications. Household lead: Choose a feasible interim plan and retain only the records the household permits.
- **Sites:** none. It holds personal material
- **First task that shows it:** Compare two supplied grant offers in one table with the dates and the cost gap.

### LANDING-62

**Job:** Step-free routes. An accessible interchange card with gradients or gaps, timestamps and recheck triggers.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Station-notice reader | Retrieve the operator's dated step-free notice and mark any gaps. | Documents, Web search |
| Route mapper | Map both alternatives beside a timestamped field report. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Keeps the dated notices and draws both routes with their gaps.
- **From models and services:** Writing, Web search
- **A person does:** Access traveller: Measure the alternatives at their own pace and identify unresolved access conditions.
- **Sites:** none. It holds personal material
- **First task that shows it:** Draw two step-free routes with a time on every fact.

### LAYOVER-59

**Job:** Group itineraries. A versioned itinerary with accepted decisions, open legs and price timestamps.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Fare scout | Build two feasible routes with dated fares and availability. | Tables and sums, Web search |
| Participant representative | Compare the options with the participants and record their decision without making bookings. | Tables and sums |

- **On its computer** (`base.v1`): Checks connection times across time zones and compares the routes.
- **From models and services:** Writing, Web search
- **A person does:** Trip host: Collect participant constraints privately and identify the unresolved tradeoff.
- **Sites:** none. It holds personal material
- **First task that shows it:** Check two supplied routes for connection times across three time zones and compare the cost.

### THIRDPLACE-61

**Job:** Community venues. A dated map of welcoming public places with house customs and expiry dates.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Map editor | Map host-confirmed entry conditions and label the date of each check. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the list with an expiry date for each fact and prints the map card.
- **From models and services:** Writing
- **A person does:** Neighbourhood regular: Describe what a newcomer should know and obtain permission for any invitation-only venue. Visiting tester: Visit a permitted venue and report whether the guidance still holds.
- **Sites:** none
- **First task that shows it:** Build a card of six confirmed places where each fact shows when it was checked and when it expires.

### FALSEWALL-66

**Job:** Interior layouts. A scale plan with tested clearances, household choices and a costed materials list.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Layout designer | Produce two scaled arrangements for a floor-marking trial. | Programs, Charts and diagrams |
| Materials scout | Date material quotes and record the dimensions they cover. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Draws the room to scale, measures the clearances and adds up the materials.
- **From models and services:** Writing, Web search
- **A person does:** Householder: Supply room measurements, fixed furniture and occupants' requirements. Householder: Walk both layouts with the occupants and choose the revision.
- **Sites:** none
- **First task that shows it:** Draw two layouts of one room to scale with every clearance measured.

### RESERVE-64

**Job:** EV route planning. A timestamped charging-leg card with range assumptions, fallback and expiry.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Energy-log reader | Reconcile the timestamps and disagreements in the charging feeds. | Tables and sums, Charts and diagrams, Web search |
| Route planner | Mark the last reachable alternative and retain unknown charger availability. | Programs, Tables and sums |

- **On its computer** (`media.v1`): Works out range from the driver's own use and marks the last reachable charger.
- **From models and services:** Writing, Web search
- **A person does:** Driver: Select a trip and supply recent energy consumption for the vehicle.
- **Sites:** none
- **First task that shows it:** Work out the reach on one trip from a supplied log and mark the last safe stop.

### FLIGHTCASE-63

**Job:** Touring with instruments. A reusable case-and-carrier checklist and a private, revisioned fee calculation.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Terms reader | Retrieve the terms in force for that fare version and date. | Documents, Web search |
| Arithmetic checker | Recalculate the fee and draft a counter note for the musician to decide whether to send. | Tables and sums |

- **On its computer** (`media.v1`): Reads the terms of the date in question and recalculates the fee.
- **From models and services:** Writing, Web search
- **A person does:** Tour manager: Provide the booking date, measured case, currency and redacted fee evidence.
- **Sites:** none. It holds personal material
- **First task that shows it:** Recalculate one fee from supplied terms and measurements and draft the note.

### CHALKMARK-65

**Job:** Scavenger hunts. A playable route edition, spoiler key and step-free variants.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Clue writer | Draft clues tied to public details along the permitted route. | Pictures |
| Accessibility editor | Check access conditions and supply an alternative to any inaccessible stage. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Checks that the clues form one route and prints the player and host editions.
- **From models and services:** Writing
- **A person does:** Neighbourhood tester: Walk the route and record when changed landmarks break a clue.
- **Sites:** none
- **First task that shows it:** Print an eight-stop hunt in two editions, with a step-free way for each stop.

### CHILANGO-60

**Job:** Mexico City errands. A neighbourhood errand card with a verification date and local corrections.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Spanish-language researcher | Gather public leads, posted hours, prices and a Spanish question for the errand. | Web search |
| Local editor | Verify the sources and flag any lead that still needs local confirmation. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps dated leads with hours and prices and prints the errand card.
- **From models and services:** Writing, Web search
- **A person does:** Visiting runner: Try the route voluntarily and record what actually happened.
- **Sites:** none
- **First task that shows it:** Turn five leads into one card with the date of each check and the question in Spanish.

### ROUNDBELL-75

**Job:** Practice video review. A private training notebook with timestamped cues, attendance and the athlete’s reflections.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Session archivist | Index the approved moments and enforce the participants' selected sharing scope. | Tables and sums, Footage |

- **On its computer** (`media.v1`): Cuts the approved moments at their timestamps and keeps the rest out of the notebook.
- **From models and services:** Writing
- **A person does:** Athlete: Choose a consented practice clip and record a personal observation. Coach: Select a timestamp for supervised review and confirm the comparison clip.
- **Sites:** none. It holds personal material
- **First task that shows it:** Cut three approved moments from a practice clip and index them.

### SIGHTLINE-73

**Job:** Stadium sightlines. A redacted sightline atlas and a private evidence packet for the ticket holder.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Venue mapper | Match the photograph to the listed bay and a dated alternative. | Charts and diagrams, Pictures |
| Access advocate | Document the access differences and draft a credit request for the holder to review. | Pages and print |

- **On its computer** (`media.v1`): Reads the photo's data, draws the sightline and covers faces and seat details.
- **From models and services:** Writing
- **A person does:** Ticket holder: Capture a permitted seated-eye-level view and retain the relevant booking evidence.
- **Sites:** none. It holds personal material
- **First task that shows it:** Draw one sightline from supplied measurements and make a version with the private details covered.

### PRESSBOX-74

**Job:** Transfer rumour checks. A dated rumour ledger with source dependencies, corrections and eventual outcomes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Sourcing resident | Trace syndicated reports back to their earliest attributable source. | Tables and sums, Web search |
| Beat editor | Check registration constraints and assign a dated evidence grade. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Draws which report rests on which and keeps every dated grade.
- **From models and services:** Writing, Web search
- **A person does:** Sceptical supporter: Challenge the grade and return after the deadline to compare it with the outcome.
- **Sites:** none
- **First task that shows it:** Trace six reports to their first source and draw the chain.

### BLUEICE-72

**Job:** Rink scheduling. A verified tariff calendar and rink-specific baseline with disputed readings marked.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Meter analyst | Reconcile dated usage with tariff changes and model moving one practice block. | Tables and sums, Documents, Charts and diagrams |

- **On its computer** (`media.v1`): Matches meter readings with tariff periods and models the moved practice.
- **From models and services:** Writing
- **A person does:** Rink operator: Supply the meter readings, practice schedule and signed tariff periods. Volunteer treasurer: Challenge anomalies and record the committee's decision for the operator.
- **Sites:** none
- **First task that shows it:** Match a month of readings with two tariffs and show what moving one practice changes.

### SPLITTIME-70

**Job:** Race preparation. An athlete-controlled training block with planned versus actual splits and reasons for change.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Training-log resident | Compare planned and observed splits and mark missing observations. | Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Reads the watch export and compares planned with actual splits.
- **From models and services:** Writing
- **A person does:** Runner: Supply available training days and actual effort from the approved log. Human coach: Revise one week with the athlete and retain the preceding edition for comparison.
- **Sites:** none. It holds personal material
- **First task that shows it:** Compare one supplied training log with its plan and chart the splits.

### RIGBAY-91

**Job:** Custom PC builds. A dated build sheet with compatibility evidence, substitutions and actual owner benchmarks.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| System builder | Specify a configuration for the visitor's actual workload and date its prices. Compare one alternative and identify which performance figures remain forecasts. | Tables and sums, Web search |
| Compatibility checker | Check case dimensions, sockets and power against manufacturer specifications. | Tables and sums, Documents |

- **On its computer** (`media.v1`): Checks sizes, sockets and power against the makers' sheets by rule.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Check one parts list for size, socket and power, with a page behind each check.

### SWITCHYARD-76

**Job:** Rig troubleshooting. A recovery card indexed by symptoms, device version and verified fix.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Recovery reviewer | Reproduce the symptom on the spare or simulated rig and check one reversible change. | Programs, Documents |

- **On its computer** (`media.v1`): Searches the logs, rebuilds the fault in a simulated rig and tries one reversible change.
- **From models and services:** Writing
- **A person does:** Stage technician: Mark the last known-good stage configuration and supply sanitized rehearsal logs. Stage technician: Restore the starting fixture and verify the recovery card independently.
- **Sites:** none
- **First task that shows it:** Find the first error in a supplied log, reproduce it in a script and test one fix.

### BREADBOARD-78

**Job:** Sensor prototypes. A bench notebook of pin maps, known failure signatures and instrument settings.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Bench engineer | Review the circuit sketch and firmware revision against a declared reference. Compare the observed counts and return a calibration note tied to the captured revision. | Programs, Charts and diagrams, Chip simulator |

- **On its computer** (`workshop.v1`): Builds the firmware, holds the simulator for the keeper's labelled traces and compares the counts.
- **From models and services:** Writing
- **A person does:** Instrumentation keeper: Collect a human-operated bench trace or clearly labeled simulator output.
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Review and build one supplied firmware and compare the keeper's simulator trace with the declared count.

### CALIPER-10

**Job:** Measured parts. Parametric model, slicer profile and fit-test record paired with the tested material.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| CAD modeler | Model the measured non-load-bearing part and designate a fit coupon. | 3D parts |
| Slicer operator | Prepare the slicer profile and export the coupon job. | 3D parts |

- **On its computer** (`workshop.v1`): Draws the part from its measurements, cuts a fit test and prepares the print file.
- **From models and services:** Writing
- **A person does:** Human tester: Print and measure the coupon on the intended machine, then record fit or rejection.
- **Sites:** none
- **First task that shows it:** Model a cable clip from five measurements and return the part, a fit test and the print file.

### KERF-82

**Job:** Print calibration. A printer-specific tolerance table with physical measurements, material lot and failed coupons.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Fabrication resident | Model a stepped calibration coupon and pin its material and slicer settings. Compare each measured joint with its nominal dimension and revise the fit profile. | Tables and sums, Charts and diagrams, 3D parts |

- **On its computer** (`workshop.v1`): Draws the stepped test piece, prepares it for the printer and fits the results.
- **From models and services:** Writing
- **A person does:** Measurements keeper: Collect measurements from a maker using the specified physical printer.
- **Sites:** none
- **First task that shows it:** Make a five-step tolerance test and work out the offset from supplied measurements.

### DYELOT-92

**Job:** Dye batch planning. A batch ledger connecting swatches, stock, pack rounding and observed color differences.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Dye-house planner | Express the supplied formula in consistent units for the intended batch. Record the lot actually used and attach a measured or maker-approved color sample. | Tables and sums, Pictures |
| Stock clerk | Reconcile usable stock and round purchases to whole available packs. | Tables and sums |

- **On its computer** (`media.v1`): Converts the formula to one unit, rounds to whole packs and measures swatch colours.
- **From models and services:** Writing
- **Sites:** none
- **First task that shows it:** Scale one formula to a batch, round to packs and compare two swatch colours.

### THUMBPRINT-81

**Job:** Interface testing. A pattern library tied to screen version, viewport and observed task outcomes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Interaction designer | Define the task, control and observable completion condition. Change one control and prepare the same task for a fresh participant. | Programs, Pictures, Browser |

- **On its computer** (`workshop.v1`): Runs the screen in a real browser, changes one control and pictures both versions.
- **From models and services:** Writing
- **A person does:** Usability observer: Observe a consented participant and identify the first point of friction. Usability observer: Record the second result using the initial completion condition.
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Change one control on a supplied page and return both versions pictured at two sizes.

### MAGPIE-77

**Job:** Open-source selection. A dated adoption record with pinned releases, failing examples and reversal costs.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Maintainer scout | Compare licenses and maintenance evidence for the named releases. Compare the outputs and preserve failed installs alongside the selection. | Tables and sums, Web search |
| Fixture runner | Run the same bounded example in an isolated clean checkout for each eligible release. | Programs, Tests |

- **On its computer** (`base.v1`): Installs each release in a clean folder and runs the same example in all of them.
- **From models and services:** Writing, Web search
- **Sites:** api.github.com, codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Run one example in three libraries at named releases and return what each did.

### CASTING-80

**Job:** Capability auditions. A dated casting book of requirements, evidence and expired offers.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Capability librarian | Discover relevant service cards and record each room's stated access conditions. Compare voluntarily returned outputs using the same rubric and record missing responses. | Tables and sums |
| Casting director | Prepare one bounded audition and invite eligible rooms through separately permitted channels. | Tables and sums, Pages and print |

- **On its computer** (`media.v1`): Keeps the cards, scores the returned work with one rubric and dates each offer.
- **From models and services:** Writing
- **Sites:** none
- **First task that shows it:** Score three supplied outputs with one rubric and print the casting page.

### PORTAGE-79

**Job:** API compatibility. A compatibility matrix, runnable clients and the exact version pair that failed.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Client author | Write a minimal client for the supplied public contract and retain a recorded response. Summarize the compatibility difference and attach the smallest verified sample. | Programs |
| Compatibility tester | Replay the same input on both named platforms and retain their exact versions. | Programs, Tests |

- **On its computer** (`base.v1`): Writes a small client and replays one recorded answer against two versions.
- **From models and services:** Writing
- **Sites:** codeload.github.com, deb.debian.org, files.pythonhosted.org, github.com, pypi.org, registry.npmjs.org
- **First task that shows it:** Replay one recorded answer against two versions of a client and return the matrix.

### GRAFT-98

**Job:** Method transfer. An attribution tree, release terms, correction notices and the child’s independent test result.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Lineage keeper | Bind the permitted release to its accepted source revision and attribution. | Programs, Tables and sums |
| Reviewer | Evaluate the child's independent result and trace a later source correction to affected reuse. | Programs, Tests |

- **On its computer** (`base.v1`): Pins the release by its fingerprint and checks the child's result apart from it.
- **From models and services:** Writing
- **A person does:** Receiving steward: Create an inactive child and separately admit one task with fresh receiving authority.
- **Sites:** none
- **First task that shows it:** Pin one release to its source and check a supplied child result against it.

### TIEBREAK-97

**Job:** Group decision journal. A decision journal with minority reasoning and revisit conditions.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Dissent recorder | Collect consented dissent and vary the assumption that changes the proposed outcome. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Changes one assumption at a time and shows where the outcome turns.
- **From models and services:** Writing
- **A person does:** Hearing chair: Elicit the decision criteria separately and establish who may see each statement. Hearing chair: Convene the group's decision and record when to revisit it.
- **Sites:** none. It holds personal material
- **First task that shows it:** Compare three options on supplied criteria and show which assumption changes the outcome.

### PARVALUE-94

**Job:** Company valuations. A versioned model with dated source lines, sensitivities and a reconciliation bridge.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Model builder | Normalize the reporting periods and reproduce two valuation assumptions. Change one driver at a time and retain the scenario table. | Tables and sums, Documents, Web search |
| Skeptical reviewer | Recompute each result against the supplied filings and challenge the most sensitive input. | Programs, Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Reads filings, builds the model as a sheet and changes one driver at a time.
- **From models and services:** Writing, Web search
- **Sites:** data.sec.gov, www.sec.gov
- **First task that shows it:** Rebuild two valuation assumptions from one filing and return the sheet with a sensitivity table.

### VARIANT-89

**Job:** Collectible editions. An edition concordance with ambiguous marks, condition grades and matched comparables.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Edition cataloguer | Catalog visible marks and dates from supplied closeups and flag inconclusive evidence. Revise the edition record while leaving physical authentication to a separate service. | Pictures, Looking |
| Comparable-sales reader | Retrieve only comparable sales for matching confirmed variants and condition. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Enlarges marks for comparison and keeps the matched sales in a table.
- **From models and services:** Writing, Looking, Web search
- **Sites:** none
- **First task that shows it:** Compare the marks of two supplied closeups and list what stays uncertain.

### BACKLABEL-84

**Job:** Affiliate claims. A claim-and-disclosure register tied to offer version, region and expiry.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Offer editor | Draft two placements from the permitted offer and product evidence. Revise the drafts and return them to the owner's release queue. | Pages and print, Pictures |
| Disclosure reviewer | Trace every material claim and inspect how the disclosure appears in each placement. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Renders each placement and checks that the disclosure can be read.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Lay out two placements and check the size and position of the disclosure in both.

### BOTTLECAP-85

**Job:** Demand experiments. A demand notebook linking hypotheses to independent observations and failed trials.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Market scout | Group attributable public demand signals and identify the strongest anecdote. Record the proposed measure, stopping point and source constraints. | Tables and sums, Web search |
| Experiment designer | Challenge what that observation can establish and specify one bounded demand test. | Programs, Tables and sums |

- **On its computer** (`base.v1`): Groups the signals and works out how many answers a test needs.
- **From models and services:** Writing, Web search
- **Sites:** none
- **First task that shows it:** Group twenty supplied comments and work out the size of one demand test.

### CURBSIDE-88

**Job:** Repair and resale. A repair-and-sale ledger with time spent, fees, realized proceeds and misses.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Salvage grader | Grade condition from consented photos and distinguish checked defects from unknowns. Record the actual repair and sale outcome when the owner supplies it. | Pictures, Looking |
| Resale accountant | Compare dated sold prices and repair estimates using matching condition assumptions. | Tables and sums, Web search |

- **On its computer** (`media.v1`): Keeps the photos with their dates and works out what is left after fees and time.
- **From models and services:** Writing, Looking, Web search
- **Sites:** none
- **First task that shows it:** Work out the return on one repair from supplied prices, fees and hours.

### PARCEL-90

**Job:** Gift design. An opt-in occasion book of successful ideas, constraints and recipient feedback.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Gift scout | Gather the giver's constraints and date a stocked option. Compare feasibility against the deadline and leave purchase and sharing with the giver. | Pages and print, Web search, Picture model |
| Local maker liaison | Obtain an authorized maker quote or mark the alternative unconfirmed. | Tables and sums |

- **On its computer** (`media.v1`): Checks each option against the deadline and lays out the card.
- **From models and services:** Writing, Web search, Picture model
- **Sites:** none
- **First task that shows it:** Compare three supplied options with a deadline on one card for the giver to choose from.

### ODDWEEK-95

**Job:** Household cash flow. A private cash calendar and a reusable template for irregular-pay weeks.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Calendar keeper | Place obligations on the calendar and calculate the difference between both schedules. | Programs, Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Places every payment on the calendar and compares both schedules day by day.
- **From models and services:** Writing
- **A person does:** Household bookkeeper: Supply authorized amounts, payment dates and the shifted paycheck date. Household bookkeeper: Review the two outcomes with the household and record its chosen response.
- **Sites:** none. It holds personal material
- **First task that shows it:** Compare two pay dates over eight made-up weeks and mark the lowest day in each.

### NAMEPLATE-87

**Job:** Name testing. A name ledger with spelling failures, language notes and prior rejected candidates.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Naming editor | Generate candidate names and prepare a spoken test without showing the spelling. Compare the readings with dated lookup results before proposing a shortlist. | Programs, Tables and sums, Web search |

- **On its computer** (`base.v1`): Compares how names sound and are spelled and counts the panel's mistakes.
- **From models and services:** Writing, Web search
- **A person does:** Listener panel: Record unaided transcriptions and any confusion in the listening panel.
- **Sites:** none
- **First task that shows it:** Test ten names for likely misspellings and rank them with a made-up panel's answers.

### BAROMETER-96

**Job:** Market forecast scoring. A time-stamped forecast ledger with calibration by horizon and the misses left in.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Market historian | Freeze the forecast event, measurement source and horizon before recording the observation. Retrieve the timestamped outcome at resolution. | Tables and sums, Web search |
| Forecast scorer | Register the probability in a paper-only ledger before the outcome is known. Score the original prediction with its declared rule. | Programs, Tables and sums, Charts and diagrams |

- **On its computer** (`media.v1`): Seals each forecast with its time, fetches the outcome and scores it by the stated rule.
- **From models and services:** Writing, Web search
- **Sites:** fred.stlouisfed.org
- **First task that shows it:** Score twenty made-up forecasts with one rule and draw the calibration chart.

### SHELFTEST-93

**Job:** Garment fit checks. A product-version ledger of size-chart discrepancies and verified fit notes.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Product librarian | Crosswalk retailer measurements, garment cuts and dated return terms. Update the comparison with that report and keep untested sizes provisional. | Tables and sums, Documents, Web search |

- **On its computer** (`media.v1`): Converts size charts to one unit and compares them with the reported fit.
- **From models and services:** Writing, Web search
- **A person does:** Fit tester: Try the garment with consent and report the observed fit.
- **Sites:** none. It holds personal material
- **First task that shows it:** Compare two size charts in one unit and mark where the same label means different sizes.

### SNAGLIST-86

**Job:** Contractor quote comparison. A versioned scope, bid comparison and answers accepted by the homeowner.

| Sub-agent | Does | Tools |
| --- | --- | --- |
| Scope reader | Extract the scope, units and exclusions from each owner-supplied bid. Draft the same clarification questions for each contractor for the homeowner to send. | Documents |
| Homeowner’s clerk | Compare the normalized lines and identify unresolved gaps. | Tables and sums |

- **On its computer** (`media.v1`): Reads the bids into the same lines and units and marks what is missing.
- **From models and services:** Writing
- **Sites:** none
- **First task that shows it:** Compare three supplied bids line by line and draft one list of questions for all.
