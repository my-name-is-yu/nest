package workspace

import (
	"errors"
	"regexp"
	"regexp/syntax"
	"strings"
	"unicode/utf16"
)

func PathFilter(pattern string, ignoreCase bool) func(string) bool {
	if pattern == "" {
		return func(string) bool { return true }
	}
	if ignoreCase {
		pattern = lower(pattern)
	}
	pattern = strings.TrimRight(pattern, "/")
	if !strings.ContainsAny(pattern, "*?[") {
		return func(path string) bool {
			if ignoreCase {
				path = lower(path)
			}
			return path == pattern || strings.HasPrefix(path, pattern+"/")
		}
	}
	var re strings.Builder
	re.WriteByte('^')
	for len(pattern) > 0 {
		switch {
		case strings.HasPrefix(pattern, "**/"):
			re.WriteString("(.*/)?")
			pattern = pattern[3:]
		case strings.HasPrefix(pattern, "**"):
			re.WriteString(".*")
			pattern = pattern[2:]
		case pattern[0] == '*':
			re.WriteString("[^/]*")
			pattern = pattern[1:]
		case pattern[0] == '?':
			re.WriteString("[^/]")
			pattern = pattern[1:]
		case pattern[0] == '[' && strings.IndexByte(pattern, ']') > 1:
			end := strings.IndexByte(pattern, ']')
			body := pattern[1:end]
			if strings.HasPrefix(body, "!") {
				body = "^" + body[1:]
			}
			re.WriteString("[" + body + "]")
			pattern = pattern[end+1:]
		default:
			n := strings.IndexAny(pattern[1:], "*?[") + 1
			if n == 0 {
				n = len(pattern)
			}
			re.WriteString(regexp.QuoteMeta(pattern[:n]))
			pattern = pattern[n:]
		}
	}
	re.WriteByte('$')
	rx, err := regexp.Compile(re.String())
	return func(path string) bool {
		if ignoreCase {
			path = lower(path)
		}
		return err == nil && rx.MatchString(path)
	}
}

func FilterTree(tree []Entry, path string) []Entry {
	match := PathFilter(path, false)
	result := []Entry{}
	for _, e := range tree {
		if match(e.Path) {
			result = append(result, e)
		}
	}
	return result
}

var backreference = regexp.MustCompile(`\\[1-9]`)

func Matcher(pattern string, fixed, ignoreCase bool) (func(string) int, error) {
	if len(pattern) > 1024 || len(utf16.Encode([]rune(pattern))) > 256 {
		return nil, errors.New("Pattern exceeds 256 characters")
	}
	if fixed {
		if ignoreCase {
			pattern = lower(pattern)
		}
		return func(s string) int {
			if !ignoreCase {
				return strings.Index(s, pattern)
			}
			folded := lower(s)
			i := strings.Index(folded, pattern)
			if i <= 0 || s == folded {
				return i
			}
			// Map the folded match back to an original byte boundary.
			for off, r := range s {
				if i <= 0 {
					return off
				}
				if r < 128 {
					i--
				} else {
					i -= len(lower(string(r)))
				}
			}
			return len(s)
		}, nil
	}
	if ignoreCase {
		pattern = "(?i)" + pattern
	}
	tree, err := syntax.Parse(pattern, syntax.Perl)
	repetitions := 0
	var safe func(*syntax.Regexp, bool) bool
	safe = func(node *syntax.Regexp, inside bool) bool {
		switch node.Op {
		case syntax.OpStar, syntax.OpPlus, syntax.OpRepeat, syntax.OpQuest:
			repetitions++
			if inside || repetitions > 25 {
				return false
			}
			inside = true
		}
		for _, sub := range node.Sub {
			if !safe(sub, inside) {
				return false
			}
		}
		return true
	}
	if err != nil || !safe(tree, false) || backreference.MatchString(pattern) {
		return nil, errors.New("Invalid or unsafe regex; simplify regex or pass --fixed")
	}
	rx, err := regexp.Compile(pattern)
	if err != nil {
		return nil, err
	}
	return func(s string) int {
		loc := rx.FindStringIndex(s)
		if loc == nil {
			return -1
		}
		return loc[0]
	}, nil
}
