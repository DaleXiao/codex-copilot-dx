package guard

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
	"unsafe"

	"github.com/clipperhouse/uax29/v2/graphemes"
)

// The tokenizer is the model's tokenizer.json as Hugging Face's
// tokenizers library runs it (XLM-RoBERTa's): special tokens split out
// first, then SentencePiece's precompiled normalization (NFKC and the
// like), a split at whitespace, Metaspace's "▁", and a Unigram model
// over its 40,003 pieces. Each token says which bytes of the text it came
// from, as the library's offsets do.

const vocabSize = 40003

// pieceNode is one node in the flat byte-prefix trie over vocab pieces.
// High-fanout nodes also own a 256-entry direct transition table so lookup
// stays O(1) at the root, after "▁", and at common lead bytes.
type pieceNode struct {
	id         int32
	firstChild int32
	nextSib    int32
	tableIdx   int32
	ch         byte
	children   uint8
}

type tokenizer struct {
	nodes   []pieceNode
	tables  [][256]int32
	scores  []float64
	maxLen  int // the longest piece, in bytes
	unk     int
	unkCost float64
	special []special
	trie    []uint32 // the charsmap's double array
	norm    []byte   // and the strings it points at
}

type special struct {
	text   string
	id     int
	lstrip bool
}

// token is a piece's id, and the bytes of the text [start, end) it is
// for.
type token struct {
	id         int
	start, end int
}

func loadTokenizer(path string) (*tokenizer, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f struct {
		AddedTokens []struct {
			ID      int    `json:"id"`
			Content string `json:"content"`
			Special bool   `json:"special"`
			Lstrip  bool   `json:"lstrip"`
		} `json:"added_tokens"`
		Normalizer struct {
			Type        string `json:"type"`
			Normalizers []struct {
				Type    string `json:"type"`
				Charmap string `json:"precompiled_charsmap"`
			} `json:"normalizers"`
			Charmap string `json:"precompiled_charsmap"`
		} `json:"normalizer"`
		Model struct {
			Type  string          `json:"type"`
			UnkID int             `json:"unk_id"`
			Vocab json.RawMessage `json:"vocab"`
		} `json:"model"`
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, err
	}
	t := &tokenizer{
		nodes:  make([]pieceNode, 1, vocabSize*3),
		scores: make([]float64, 0, vocabSize),
		unk:    f.Model.UnkID,
	}
	t.nodes[0] = pieceNode{id: -1, tableIdx: -1}
	least := 0.0
	if err := parseVocab(f.Model.Vocab, func(piece []byte, score float64) {
		id := len(t.scores)
		t.scores = append(t.scores, score)
		if len(piece) > 0 {
			t.insertPiece(piece, id)
			t.maxLen = max(t.maxLen, len(piece))
		}
		least = min(least, score)
	}); err != nil {
		return nil, err
	}
	if f.Model.Type != "Unigram" || len(t.scores) != vocabSize {
		return nil, fmt.Errorf("a %s model of %d pieces", f.Model.Type, len(t.scores))
	}
	t.unkCost = least - 10
	for _, a := range f.AddedTokens {
		if a.Special {
			t.special = append(t.special, special{a.Content, a.ID, a.Lstrip})
		}
	}
	cm := f.Normalizer.Charmap
	if f.Normalizer.Type == "Sequence" && len(f.Normalizer.Normalizers) == 1 {
		cm = f.Normalizer.Normalizers[0].Charmap
	}
	raw, err := base64.StdEncoding.DecodeString(cm)
	if err != nil || len(raw) < 4 {
		return nil, errors.New("no precompiled charsmap")
	}
	n := int(binary.LittleEndian.Uint32(raw))
	if n%4 != 0 || 4+n > len(raw) {
		return nil, errors.New("bad precompiled charsmap")
	}
	t.trie = make([]uint32, n/4)
	for i := range t.trie {
		t.trie[i] = binary.LittleEndian.Uint32(raw[4+4*i:])
	}
	t.norm = raw[4+n:]
	return t, nil
}

// encode is text's tokens, without <s> and </s>.
func (t *tokenizer) encode(text string) []token {
	var out []token
	at := 0
	for at < len(text) {
		s, e, id := t.nextSpecial(text, at)
		if s < 0 {
			s, e = len(text), len(text)
		}
		out = t.encodePlain(out, text[at:s], at)
		if id >= 0 {
			out = append(out, token{id, s, e})
		}
		at = e
	}
	return out
}

// nextSpecial is the first special token in text from at on (the longest
// there), with the whitespace before it for one that strips it.
func (t *tokenizer) nextSpecial(text string, at int) (int, int, int) {
	best, end, id := -1, -1, -1
	for _, sp := range t.special {
		i := strings.Index(text[at:], sp.text)
		if i < 0 {
			continue
		}
		s, e := at+i, at+i+len(sp.text)
		if sp.lstrip {
			for s > at {
				r, n := utf8.DecodeLastRuneInString(text[at:s])
				if !unicode.IsSpace(r) {
					break
				}
				s -= n
			}
		}
		if best < 0 || s < best || s == best && e > end {
			best, end, id = s, e, sp.id
		}
	}
	return best, end, id
}

// nchar is a character of the normalized text, and the bytes of the
// text it came from.
type nchar struct {
	r    rune
	s, e int
}

func (t *tokenizer) encodePlain(out []token, text string, base int) []token {
	if text == "" {
		return out
	}
	norm := t.normalize(text, base)
	var prefixed []nchar
	for _, piece := range pretokenize(norm) {
		// Metaspace: spaces become ▁, the piece starts with one, and each
		// ▁ starts a word of its own
		for i := range piece {
			if piece[i].r == ' ' {
				piece[i].r = '▁'
			}
		}
		if piece[0].r != '▁' {
			prefixed = append(prefixed[:0], nchar{'▁', piece[0].s, piece[0].e})
			prefixed = append(prefixed, piece...)
			piece = prefixed
		}
		w := 0
		for i := 1; i <= len(piece); i++ {
			if i == len(piece) || piece[i].r == '▁' {
				out = t.unigram(out, piece[w:i])
				w = i
			}
		}
	}
	return out
}

// pretokenize splits at whitespace: a run of it is dropped, unless it
// follows a digit, when each of its characters is a piece of its own.
func pretokenize(cs []nchar) [][]nchar {
	var out [][]nchar
	w := -1
	flush := func(i int) {
		if w >= 0 {
			out = append(out, cs[w:i])
			w = -1
		}
	}
	for i := 0; i < len(cs); {
		if !unicode.IsSpace(cs[i].r) {
			if w < 0 {
				w = i
			}
			i++
			continue
		}
		flush(i)
		j := i
		for j < len(cs) && unicode.IsSpace(cs[j].r) {
			j++
		}
		if i > 0 && cs[i-1].r >= '0' && cs[i-1].r <= '9' {
			for k := i; k < j; k++ {
				out = append(out, cs[k:k+1:k+1])
			}
		}
		i = j
	}
	flush(len(cs))
	return out
}

// normalize is SentencePiece's precompiled normalization of text, as the
// tokenizers library does it: each grapheme of under 6 bytes looked up
// whole, and else each of its characters.
func (t *tokenizer) normalize(text string, base int) []nchar {
	out := make([]nchar, 0, len(text))
	add := func(part string, at int, to string) {
		// the first characters of to are the first of part's, in turn;
		// any more are put after the last
		var orig [][2]int
		for i := 0; i < len(part); {
			_, width := utf8.DecodeRuneInString(part[i:])
			orig = append(orig, [2]int{base + at + i, base + at + i + width})
			i += width
		}
		k := 0
		for _, r := range to {
			o := orig[min(k, len(orig)-1)]
			out = append(out, nchar{r, o[0], o[1]})
			k++
		}
	}
	g := graphemes.FromString(text)
	for g.Next() {
		gr, at := g.Value(), g.Start()
		if len(gr) < 6 {
			if to, ok := t.transform(gr); ok {
				add(gr, at, to)
				continue
			}
		}
		for i := 0; i < len(gr); {
			r, width := utf8.DecodeRuneInString(gr[i:])
			part := gr[i : i+width]
			if to, ok := t.transform(part); ok {
				add(part, at+i, to)
			} else {
				out = append(out, nchar{r, base + at + i, base + at + i + len(part)})
			}
			i += width
		}
	}
	return out
}

// transform is what the charsmap maps the shortest key at the start of s
// to.
func (t *tokenizer) transform(s string) (string, bool) {
	unit := func(i uint32) (uint32, bool) {
		if int(i) >= len(t.trie) {
			return 0, false
		}
		return t.trie[i], true
	}
	offset := func(u uint32) uint32 { return (u >> 10) << ((u & (1 << 9)) >> 6) }
	pos := uint32(0)
	u, ok := unit(pos)
	if !ok {
		return "", false
	}
	pos ^= offset(u)
	for i := 0; i < len(s); i++ {
		c := uint32(s[i])
		if c == 0 {
			break
		}
		pos ^= c
		u, ok = unit(pos)
		if !ok || u&((1<<31)|0xFF) != c {
			return "", false
		}
		pos ^= offset(u)
		if (u>>8)&1 == 1 {
			v, ok := unit(pos)
			if !ok {
				return "", false
			}
			at := int(v & ((1 << 31) - 1))
			if at > len(t.norm) {
				return "", false
			}
			end := at
			for end < len(t.norm) && t.norm[end] != 0 {
				end++
			}
			return string(t.norm[at:end]), true
		}
	}
	return "", false
}

// unigram is the Viterbi best split of word into pieces, as the
// tokenizers library finds it (on a tie the split found first), with a
// run of characters no piece has as one <unk>.
func (t *tokenizer) unigram(out []token, word []nchar) []token {
	var buf [256]byte
	s := buf[:0]
	var atBuf [128]int
	at := atBuf[:0]
	for _, c := range word {
		at = append(at, len(s))
		s = utf8.AppendRune(s, c.r)
	}
	at = append(at, len(s))

	type node struct {
		score float64
		from  int
		id    int
		set   bool
	}
	var bestBuf [128]node
	var best []node
	if len(word)+1 <= len(bestBuf) {
		best = bestBuf[:len(word)+1]
		clear(best)
	} else {
		best = make([]node, len(word)+1)
	}
	best[0].set = true
	hasTrie := len(t.nodes) > 0
	for ci := 0; ci < len(word); ci++ {
		if !best[ci].set {
			continue
		}
		base := best[ci].score
		single := false
		if hasTrie {
			cur := int32(0)
			fromByte := at[ci]
			for cj := ci + 1; cj <= len(word) && at[cj]-fromByte <= t.maxLen; cj++ {
				for b := at[cj-1]; b < at[cj]; b++ {
					cur = t.stepTrie(cur, s[b])
					if cur == 0 {
						break
					}
				}
				if cur == 0 {
					break
				}
				if id := t.nodes[cur].id; id >= 0 {
					c := base + t.scores[id]
					if n := &best[cj]; !n.set || c > n.score {
						*n = node{c, ci, int(id), true}
					}
					if cj == ci+1 {
						single = true
					}
				}
			}
		}
		if !single {
			cj := ci + 1
			c := base + t.unkCost
			if n := &best[cj]; !n.set || c > n.score {
				*n = node{c, ci, t.unk, true}
			}
		}
	}
	var revBuf [64]token
	rev := revBuf[:0]
	for to := len(word); to > 0; {
		n := best[to]
		rev = append(rev, token{n.id, word[n.from].s, word[to-1].e})
		to = n.from
	}
	for i := len(rev) - 1; i >= 0; i-- {
		tk := rev[i]
		if tk.id == t.unk && len(out) > 0 && out[len(out)-1].id == t.unk && i < len(rev)-1 {
			out[len(out)-1].end = tk.end
			continue
		}
		out = append(out, tk)
	}
	return out
}

func (t *tokenizer) insertPiece(piece []byte, id int) {
	cur := int32(0)
	for _, b := range piece {
		if ti := t.nodes[cur].tableIdx; ti >= 0 {
			if next := t.tables[ti][b]; next != 0 {
				cur = next
				continue
			}
			idx := int32(len(t.nodes))
			t.nodes = append(t.nodes, pieceNode{id: -1, tableIdx: -1, ch: b})
			t.tables[ti][b] = idx
			cur = idx
			continue
		}
		var found int32
		for child := t.nodes[cur].firstChild; child != 0; child = t.nodes[child].nextSib {
			if t.nodes[child].ch == b {
				found = child
				break
			}
		}
		if found != 0 {
			cur = found
			continue
		}
		idx := int32(len(t.nodes))
		nextSib := t.nodes[cur].firstChild
		t.nodes = append(t.nodes, pieceNode{id: -1, nextSib: nextSib, tableIdx: -1, ch: b})
		t.nodes[cur].firstChild = idx
		t.nodes[cur].children++
		if t.nodes[cur].children == 8 {
			ti := int32(len(t.tables))
			t.tables = append(t.tables, [256]int32{})
			tbl := &t.tables[ti]
			for child := t.nodes[cur].firstChild; child != 0; child = t.nodes[child].nextSib {
				tbl[t.nodes[child].ch] = child
			}
			t.nodes[cur].tableIdx = ti
		}
		cur = idx
	}
	if t.nodes[cur].id < 0 {
		t.nodes[cur].id = int32(id)
	}
}

func (t *tokenizer) stepTrie(cur int32, b byte) int32 {
	n := &t.nodes[cur]
	if n.tableIdx >= 0 {
		return t.tables[n.tableIdx][b]
	}
	for child := n.firstChild; child != 0; child = t.nodes[child].nextSib {
		if t.nodes[child].ch == b {
			return child
		}
	}
	return 0
}

// parseVocab decodes tokenizer.json's model.vocab ("[[piece, score], ...]")
// in one linear scan, falling back to json.Unmarshal only for escaped strings.
func parseVocab(raw []byte, fn func(piece []byte, score float64)) error {
	i, n := 0, len(raw)
	skipWS := func() {
		for i < n && (raw[i] == ' ' || raw[i] == '\t' || raw[i] == '\r' || raw[i] == '\n') {
			i++
		}
	}
	skipWS()
	if i >= n || raw[i] != '[' {
		return errors.New("vocab is not an array")
	}
	i++
	skipWS()
	if i < n && raw[i] == ']' {
		i++
		skipWS()
		if i != n {
			return errors.New("trailing data in vocab")
		}
		return nil
	}
	var scratch []byte
	for {
		skipWS()
		if i >= n || raw[i] != '[' {
			return errors.New("bad vocab entry")
		}
		i++
		skipWS()
		if i >= n || raw[i] != '"' {
			return errors.New("bad vocab piece")
		}
		qStart := i
		i++
		hasEscape := false
		for i < n {
			c := raw[i]
			if c == '"' {
				break
			}
			if c == '\\' {
				hasEscape = true
				i += 2
				continue
			}
			if c < 0x20 {
				return errors.New("control byte in vocab piece")
			}
			i++
		}
		if i >= n || raw[i] != '"' {
			return errors.New("unterminated vocab piece")
		}
		var piece []byte
		if !hasEscape {
			piece = raw[qStart+1 : i]
		} else {
			var p string
			if err := json.Unmarshal(raw[qStart:i+1], &p); err != nil {
				return err
			}
			scratch = append(scratch[:0], p...)
			piece = scratch
		}
		i++
		skipWS()
		if i >= n || raw[i] != ',' {
			return errors.New("expected comma in vocab entry")
		}
		i++
		skipWS()
		numStart := i
		for i < n && raw[i] != ']' && raw[i] != ' ' && raw[i] != '\t' && raw[i] != '\r' && raw[i] != '\n' {
			i++
		}
		numStr := ""
		if i > numStart {
			numStr = unsafe.String(unsafe.SliceData(raw[numStart:i]), i-numStart)
		}
		score, err := strconv.ParseFloat(numStr, 64)
		if err != nil {
			return err
		}
		skipWS()
		if i >= n || raw[i] != ']' {
			return errors.New("unclosed vocab entry")
		}
		i++
		fn(piece, score)
		skipWS()
		if i >= n {
			return errors.New("unterminated vocab array")
		}
		if raw[i] == ',' {
			i++
			continue
		}
		if raw[i] == ']' {
			i++
			skipWS()
			if i != n {
				return errors.New("trailing data in vocab")
			}
			return nil
		}
		return errors.New("unexpected token in vocab")
	}
}
