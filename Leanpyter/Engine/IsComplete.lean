import Leanpyter.Engine.Chars

/-!
# Input completeness

Answers `is_complete_request`, which consoles use to decide whether Enter
submits the input or starts a new line.  The check is lexical:

* unclosed brackets, strings, or block comments mean more input follows;
* so does a last line ending in a token that needs a continuation (`:=`,
  `by`, `=>`, `fun`, `do`, an arrow, ...);
* an indented last line continues a block until an empty line ends it.
-/

namespace Leanpyter.Engine

/-- The verdict for a piece of input. -/
inductive Completeness where
  | complete
  /-- More input expected; the frontend indents the next line by `indent`. -/
  | incomplete (indent : String)
  | invalid
  deriving Repr, BEq

/-- Keywords after which a line cannot end a command. -/
def continuationKeywords : List String :=
  ["by", "fun", "λ", "do", "then", "else", "where", "with", "from", "calc", "in"]

/-- Symbols after which a line cannot end a command. -/
def continuationSymbols : List String :=
  [":=", "=>", "|", ",", "→", "->", "←", "<-", "↔", "∧", "∨", "=", "+", "-", "*", ":", "·",
   "<;>", "<|", "|>", "$"]

/-- Whether a line is a docstring or attribute that must precede a declaration. -/
def isDeclarationPrefix (line : String) : Bool :=
  (line.startsWith "/--" && line.endsWith "-/") || (line.startsWith "@[" && line.endsWith "]")

/-- Whether a line ends in a tactic location `at *`, which is complete. -/
def endsWithWildcardLocation (line : String) : Bool :=
  ((line.splitOn " ").filter (!·.isEmpty)).reverse.take 2 == ["*", "at"]

/-- Whether a line ends in a token that needs a continuation. -/
def needsContinuation (line : String) : Bool :=
  let lastWord := (line.splitOn " ").getLast!
  isDeclarationPrefix line || continuationKeywords.contains lastWord ||
    (!endsWithWildcardLocation line &&
      continuationSymbols.any fun (sym : String) => line.endsWith sym)

/-- Lexical state while scanning for unclosed constructs. -/
structure LexState where
  depth : Int := 0
  inString : Bool := false
  inChar : Bool := false
  escaped : Bool := false
  commentDepth : Nat := 0
  lineComment : Bool := false
  prev : Char := ' '

/-- Advances the lexical scan by one character. -/
def LexState.step (s : LexState) (c : Char) : LexState :=
  let s' := { s with prev := c }
  if s.lineComment then
    if c == '\n' then { s' with lineComment := false } else s'
  else if s.commentDepth > 0 then
    if s.prev == '-' && c == '/' then { s' with commentDepth := s.commentDepth - 1, prev := ' ' }
    else if s.prev == '/' && c == '-' then { s' with commentDepth := s.commentDepth + 1, prev := ' ' }
    else s'
  else if s.inString || s.inChar then
    if s.escaped then { s' with escaped := false }
    else if c == '\\' then { s' with escaped := true }
    else if s.inString && c == '"' then { s' with inString := false }
    else if s.inChar && c == '\'' then { s' with inChar := false }
    else s'
  else if c == '"' then { s' with inString := true }
  -- A quote after an identifier character is part of a name such as `x'`.
  else if c == '\'' && !(Lean.isIdRest s.prev) then { s' with inChar := true }
  else if s.prev == '-' && c == '-' then { s' with lineComment := true }
  else if s.prev == '/' && c == '-' then { s' with commentDepth := 1, prev := ' ' }
  else if "([{⟨⦃".contains c then { s' with depth := s.depth + 1 }
  else if ")]}⟩⦄".contains c then { s' with depth := s.depth - 1 }
  else s'

/-- The leading whitespace of a line. -/
def indentOf (line : String) : String :=
  stringOfChars (line.toList.takeWhile (· == ' '))

/-- A line with any trailing `--` comment (outside strings) removed, trimmed. -/
def stripLineComment (line : String) : String :=
  let chars := line.toList
  let cut := (chars.zip (chars.drop 1)).zipIdx.foldl (init := (none, LexState.mk 0 false false false 0 false ' ')) fun
    | (some i, s), _ => (some i, s)
    | (none, s), ((a, b), i) =>
      let s := s.step a
      if !s.inString && !s.inChar && s.commentDepth == 0 && a == '-' && b == '-' then (some i, s)
      else (none, s)
  (stringOfChars (match cut.1 with | some i => chars.take i | none => chars)).trimAscii.copy

/--
The verdict for console input.  Input whose last line is empty or blank,
as a console sends when Enter is pressed on an empty line, is complete once
its brackets, strings, and comments are closed.
-/
def completeness (code : String) : Completeness :=
  let s := code.foldl LexState.step {}
  let lines := code.splitOn "\n"
  let last := lines.getLast!
  let lastCode := (lines.reverse.find? (!·.trimAscii.isEmpty)).getD ""
  let stripped := stripLineComment lastCode
  if s.depth < 0 then .invalid
  else if s.inString || s.commentDepth > 0 || s.depth > 0 then .incomplete (indentOf lastCode)
  else if code.trimAscii.isEmpty || (lines.length > 1 && last.trimAscii.isEmpty) then .complete
  else if needsContinuation stripped then .incomplete (indentOf lastCode ++ "  ")
  else if !last.trimAscii.isEmpty && last.startsWith " " then .incomplete (indentOf last)
  else .complete

end Leanpyter.Engine
