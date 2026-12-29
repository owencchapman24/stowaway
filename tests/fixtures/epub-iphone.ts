/** Host-only original books for the physical iPhone checks. No downloaded content. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { epubEntries, makeZip, xhtml } from '../../src/epub-spike/fixtures';

const picture = '<img src="../Images/pixel.png" alt="Harbor at dusk"/>';
const toc = (items: string) => xhtml('<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>' + items + '</ol></nav>');

function illustratedBook(title: string, uuid: string, description: string) {
  const entries = epubEntries();
  const item = (name: string) => entries.find((e) => e.name === 'Book/' + name)!;
  const opf = item('package.opf');
  opf.text = opf.text!.replace('Synthetic Café 航海', title).replace('Stowaway Test Author', 'Stowaway Sample')
    .replace('synthetic-001', 'urn:uuid:' + uuid).replace('Original diagnostic prose.', description)
    .replace('</metadata>', '<meta property="dcterms:modified">2026-12-29T00:00:00Z</meta></metadata>');
  item('Images/pixel.png').bytes = new Uint8Array(readFileSync(join(__dirname, '../../assets/harbor.png')));
  return { entries, item, opf };
}

// Keep the exact M1b.3 sample available for re-selection. Repack only changes ZIP compression.
export function lowWater(repack = false) {
  const { entries, item } = illustratedBook('Low Water', '46b20006-48bd-4025-a24c-80c7bdbbf4a0',
    'A small mystery at the end of a pier.');
  item('Text/front.xhtml').deflate = repack;
  item('Text/front.xhtml').text = xhtml(`<h1>The Spare Key</h1>${picture}
<p>Every house on Gull Street had two front doors. The blue one opened onto the pavement. The green one opened onto the sea.</p>
<p>In the spring of her twelfth year, Kit inherited a third key.</p>
<p>It arrived in a little paper envelope from her grandmother, who had moved inland to grow roses. A single sentence was written on the flap.</p>
<blockquote>Go down to the pier at the lowest tide of the year.</blockquote>
<p>Kit took a sandwich, a dry pair of socks and her father’s tide book. According to the book she had forty minutes.</p>`.replace(/\n/g, ''));
  item('Text/main.xhtml').text = xhtml(`<h1>Under the Pier</h1>
<p>She knew all the people who worked on the pier. One fried fish, one mended nets, and one sold tickets for the ferry with a solemn promise that the next boat would be along shortly. That morning there was nobody at the ticket window.</p>
<p>The gulls stood in a neat white line along the railing. Their heads turned as she passed.</p>
<p>At the end of the pier she found an iron ladder. Normally it ended in a garden of floating green ribbons. Today it went straight down to a shelf of pale stone.</p>
<p>Kit put the sandwich in her pocket and climbed down.</p>
<p>Underneath the pier the world was striped. Bright strips of morning lay across dark strips of sand. At the center of the very last bright strip stood a green door.</p>
<p>It had a brass letter slot and a little round window and, six inches off the ground, a keyhole. She had to kneel to try the key.</p>
<p>The door swung inward without the slightest complaint.</p>
<h2>The lost property office</h2>
<p>Inside, a man in a woolly hat sat on a very tall stool. Around him were shelves of spectacles and umbrellas, rings and fountain pens, and one perfectly clean pair of dancing shoes.</p>
<p>“Name?” he said.</p>
<p>“Kit Bell.”</p>
<p>He ran a finger down a crowded ledger. “You’re collecting for your grandmother.”</p>
<p>Kit nodded. The man slid a small jar across the counter. Inside it was a folded square of paper and a little blue bead of water that rolled from one corner of the glass to the other.</p>
<p>“She dropped this from the ferry one November. Took us quite a while to find it.”</p>
<p>Kit held the jar up to the light. The words on the paper were in her own handwriting. She could just make out the first line.</p>
<blockquote>Dear Gran, I made it all the way across by myself.</blockquote>
<p>It was her very first postcard. She remembered buying it at the far landing, and the extra penny the postmistress had given her for getting the address right.</p>
<p>“I thought she never got it,” she said.</p>
<p>“She carried it everywhere for three years,” said the man. “Mind the step.”</p>
<p>The first inch of the tide had reached the doorstep.</p>
<p>Kit climbed back into the sunshine with the jar tucked under one arm. There was time to eat half the sandwich while she waited for the bus. She gave the rest to the smallest gull.</p>
<p>When she reached home she set the jar in a box, packed it carefully with her spare socks and wrote the address from memory.</p>
<p>This time, just to be sure, she went along with it.</p>`);
  item('Text/end.xhtml').text = xhtml(`<h2>From the Tide Book</h2><p>One week later a new entry appeared in the margin of the July tables.</p>${picture}<p><em>Lost property office. Open once a year. Visitors are advised to bring dry socks.</em></p>`);
  item('nav.xhtml').text = toc('<li><a href="Text/front.xhtml">The Spare Key</a></li>' +
    '<li><a href="Text/main.xhtml">Under the Pier</a></li><li><a href="Text/end.xhtml">From the Tide Book</a></li>');
  return makeZip(entries);
}

// A real, complete book with a long staging window. No injected failure or artificial delay.
export function harborLog() {
  const { entries, item, opf } = illustratedBook('Harbor Log', 'f7d3fe4b-3df6-453e-8b6e-963ebd11f98a',
    'Three hundred watches at Gull Street Pier.');
  const watches = Array.from({ length: 300 }, (_, i) => {
    const n = String(i + 1).padStart(3, '0');
    const tide = ['rising', 'high', 'falling', 'low'][i % 4];
    const observations = Array.from({ length: 32 }, (_, j) =>
      `<p>Watch ${n}, buoy ${j + 1}. The tide is ${tide}. The ferry passed the outer light with ${(i + 3 * j) % 47 + 1} passengers aboard.</p>`);
    return { id: 'w' + n, href: 'Text/w' + n + '.xhtml', title: 'Watch ' + n,
      text: xhtml(`<h1>Watch ${n}</h1>` + (i % 10 === 0 ? picture : '') + observations.join('')) };
  });
  const manifest = watches.map((w) => `<item id="${w.id}" href="${w.href}" media-type="application/xhtml+xml"/>`).join('');
  const spine = watches.map((w) => `<itemref idref="${w.id}"/>`).join('');
  opf.text = opf.text!.replace(/<manifest>.*?<item id="picture"/, '<manifest>' + manifest + '<item id="picture"')
    .replace(/<spine[^>]*>.*?<\/spine>/, '<spine>' + spine + '</spine>');
  item('nav.xhtml').text = toc(watches.map((w) => `<li><a href="${w.href}">${w.title}</a></li>`).join(''));
  return makeZip([
    ...entries.filter((e) => !e.name.startsWith('Book/Text/')),
    ...watches.map((w) => ({ name: 'Book/' + w.href, text: w.text, deflate: true })),
  ]);
}
