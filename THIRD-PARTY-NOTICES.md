# Third-party notices

## Classic sample manuscripts

The repository's development fixtures contain the first three chapters of
Jane Austen's *Pride and Prejudice*, Lewis Carroll's *Alice's Adventures in
Wonderland*, and Bram Stoker's *Dracula*. Project Gutenberg lists these original
English texts as public domain in the USA. The complete source files, production
credits, and Project Gutenberg licenses are retained under
`app/fixtures/classics/*/src/source.txt`. Installable builds include only the
three *Alice* chapters and their annotations, as the sample book the library
offers. Added editorial annotations are separate from the original prose.

This application is GPL-3.0-or-later; its own licence is in `COPYING`. What
follows is everything vendored INTO the source tree from somewhere else, and the
licence it arrived under. A dependency resolved at build time is not listed here
— this file is about code that ships inside this repository.

## Lucide (icons)

- Upstream: https://lucide.dev
- Version transcribed: `lucide-react` 0.564.0
- Where it lives here: `app/ui/src/icons.ts`
- Licence: ISC (with MIT for the portions derived from Feather)

Only the icons this application actually draws are vendored, as path data, on
Lucide's own 24x24 grid. There is no runtime dependency, no font file and no
network fetch: this application is offline and has no way to reach a CDN.
Modifications: `<line x1 y1 x2 y2>` elements in the upstream icon nodes are
written as the equivalent `M<x1> <y1>L<x2> <y2>` path so that every icon is one
kind of data. No shape was redrawn.

ISC and MIT are both permissive and compatible with GPL-3.0-or-later.

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2026 as part of
Feather (MIT). All other copyright (c) for Lucide are held by Lucide
Contributors 2026.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

```
The MIT License (MIT) (for portions derived from Feather)

Copyright (c) 2013-2026 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Crimson Pro (prose typeface)

- Upstream: https://github.com/Fonthausen/CrimsonPro
- Version: 1.003 (Regular, Italic, Bold, Bold Italic)
- Where it lives here: `app/ui/fonts/` (copied flat into the built `dist`)
- Licence: SIL Open Font License 1.1

The default serif for the manuscript, so every machine sets the prose in the
same face. Modifications: the TrueType files were converted to WOFF2 with
fontTools, with no subsetting and no change to any glyph, name or metric. The
font declares no Reserved Font Name.

```
Copyright 2018 The Crimson Pro Project Authors (https://github.com/Fonthausen/CrimsonPro)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## Crimson Text, EB Garamond, Libre Baskerville and Source Serif 4 (book fonts)

- Where they live here: `app/ui/fonts/` (copied flat into the built `dist`, and
  embedded in PDF proofs)
- Licence: SIL Open Font License 1.1, as reproduced under Crimson Pro above

Regular, Italic, Bold and Bold Italic of each:

- Crimson Text 1.100, https://github.com/googlefonts/Crimson at `4f1458ae`. The
  TrueType files were converted to WOFF2 with fontTools, with no other change.
- EB Garamond 1.002 (italics 1.001),
  https://github.com/octaviopardo/EBGaramond12 at `106a4a6d`. Unmodified WOFF2
  files.
- Libre Baskerville 2.005, https://github.com/impallari/Libre-Baskerville at
  `d20160cf`. Unmodified WOFF2 files.
- Source Serif 4 4.005, https://github.com/adobe-fonts/source-serif at
  `80d3f889`. Unmodified WOFF2 files, renamed on disk only.

```
Copyright 2010 The Crimson Text Project Authors (https://github.com/googlefonts/Crimson)

Copyright 2017 The EB Garamond Project Authors (https://github.com/octaviopardo/EBGaramond12)
Copyright 2025 Deborah Khodanovich (RCS citation glyphs)

Copyright 2012 The Libre Baskerville Project Authors (https://github.com/impallari/Libre-Baskerville) with Reserved Font Name Libre Baskerville.

Copyright 2014 - 2023 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'. All Rights Reserved. Source is a trademark of Adobe in the United States and/or other countries.
```
