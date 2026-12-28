# Binary staged files for leak-guard.sh, which sources this from its own folder when git calls a
# staged file binary. Never run alone.
#
# git shows such a file as "Binary files differ", so the content tiers saw nothing in it: a secret
# saved as UTF-16, or in a text file a committed .gitattributes marks -diff, passed. Each file git
# calls binary is read here and its added lines handed to the tiers like any other:
#   - a file holding no NUL byte is text whatever its attributes say, and is diffed as text;
#   - a file starting with a UTF-16 byte-order mark is decoded in that order, refused if it cannot
#     be, and then read as plain text too, since two bytes at the start prove nothing of the rest;
#   - any other file is read three times and all of it scanned: decoded whole as UTF-16 in both byte
#     orders, dropping what does not decode, and as plain text, which the tags of a picture or an
#     audio file hold (Phillip #120374). A sample cannot decide this: text in another script before an
#     ASCII secret leaves no NUL pattern in the head, and the secret would sit past it.
# Tier 1c still refuses key files by name. The added lines come from comparing the HEAD and staged
# readings, and a file with no HEAD version at its path (added, renamed or copied) is read whole.
# CR is stripped after decoding, so anchored patterns behave as they do for UTF-8, and a run of zero
# characters ends a line: diff calls a text that holds one binary and prints none of it, so such a
# file used to pass unscanned. git's textconv is never applied. Decoded content stays in a folder only
# this user can read, removed on exit.
# Design reviewed by Morticia (#35603) and Roger (#35607). smokestack owns this file and delivers
# it beside leak-guard.sh with `bun run shared-core:write`. Like that file it must run under bash
# 3.2; it uses od, awk, iconv and diff, which Git for Windows, macOS and Linux all ship.
# shellcheck shell=bash

# Refuses with a reason, for a step whose failure would leave the content tiers nothing to scan.
decode_refuse() {
	echo "x leak-guard: $1, so the staged content was not checked." >&2
	exit 1
}

# How the blob saved at $1 is read: text (no NUL byte), le-bom, be-bom, or utf16 for any other.
reading_of() {
	local status=0 nul bom
	# The bytes go to a file, and each step's status is checked: a failed od, or a grep that could not
	# read, would otherwise count no NUL and call a UTF-16 file text (Roger #35674). grep -c exits 1
	# for a count of 0, which is the answer, not a failure. A file and not grep -q, because an early
	# exit makes od die of SIGPIPE.
	od -An -v -tx1 "$1" >"$1.hex" || decode_refuse "od could not read a staged binary file"
	# A counted scan (leak-guard-scan.sh): a grep killed mid-count no longer reads as no NUL.
	scan_tally_file "$1.hex" ' 00' || status=$?
	[ "$status" = 0 ] || decode_refuse "grep could not read a staged binary file"
	# shellcheck disable=SC2154 # scan_n is set by scan_tally_file in leak-guard-scan.sh
	nul="$scan_n"
	if [ "$nul" = 0 ]; then
		echo text
		return 0
	fi
	# The byte-order probe is read into a variable first: a case word ignores its substitution's
	# status, so a failed head, od or tr gave an empty word and read the file as utf16 (Roger #36210).
	# The assignment takes the pipeline's, and pipefail (set by leak-guard.sh) covers every stage.
	bom="$(head -c 2 "$1" | od -An -tx1 | tr -d ' \n')" ||
		decode_refuse "the byte-order probe could not read a staged binary file"
	case "$bom" in
	fffe) echo le-bom ;;
	feff) echo be-bom ;;
	*) echo utf16 ;;
	esac
}

# Copies decoded text from stdin to stdout with CR removed and each run of zero characters turned into
# one newline. A key next to a zero character is then still whole, and starts or ends its line.
plain_lines() { LC_ALL=C tr -ds '\r' '\000' | LC_ALL=C tr '\000' '\n'; }

# Copies the plain text in the bytes on stdin to stdout, each run of six or more readable characters on
# a line. Shorter runs are chance: two or three letters in a picture matched private names. Only ASCII
# is readable here, so a private name with an accent in a picture's tag is not seen.
plain_text() { LC_ALL=C tr -cs '\t\n -~' '\n' | LC_ALL=C awk 'length >= 6'; }

# Writes the blob saved at $1, read as $2, to stdout as UTF-8 text through plain_lines. A marked file
# is decoded strictly; an unmarked one in both orders, dropping what does not decode (iconv -c exits 1
# for that; more is a failure). Both are read as plain text last, so UTF-16 line numbers stay. Any failure
# returns non-zero: every caller runs this under `||`, where set -e is off, so each is checked (#35689).
read_blob() {
	local status order
	case "$2" in
	text) tr -d '\r' <"$1" || return 1 ;;
	le-bom | be-bom) iconv -f UTF-16 -t UTF-8 <"$1" | plain_lines && printf '\n' && plain_text <"$1" || return 1 ;;
	utf16)
		for order in UTF-16LE UTF-16BE; do
			status=0
			iconv -c -f "$order" -t UTF-8 <"$1" >"$1.$order" || status=$?
			[ "$status" -gt 1 ] && return 1
			plain_lines <"$1.$order" || return 1
			printf '\n' || return 1
		done
		plain_text <"$1" || return 1
		;;
	*) return 1 ;;
	esac
}

# Writes the diff, with $1 lines of context, of files $2 and $3 to $4 without its file headers. Hunk
# headers stay, so lines from two hunks are never read as adjacent. diff exits 1 when the files
# differ, the expected case; 2 is a failure, and refuses. Called in this shell and never in a
# pipeline, so that the refusal stops the guard. The headers are the first two lines (the two files
# are the guard's own), and only those are dropped: dropping every line starting +++ or --- also
# dropped added content starting ++ or --, unscanned (Morticia, 7f2bc58). -a reads both as text
# whatever they hold, and a difference reported without a hunk after the headers is refused, never
# dropped: "Binary files differ" was, as if it were a header, and the file passed unscanned.
added_diff() {
	local status=0 hunk=''
	diff -a -U"$1" "$2" "$3" >"$4.raw" || status=$?
	[ "$status" -gt 1 ] && decode_refuse 'diff failed on a staged binary file'
	{ read -r hunk && read -r hunk && IFS= read -r hunk; } <"$4.raw" || hunk=''
	case "$status$hunk" in 0* | 1'@@ '*) ;; *) decode_refuse 'diff showed no lines of a staged binary file that differs' ;; esac
	sed '1,2d' "$4.raw" >"$4" || decode_refuse 'sed failed on a staged binary file'
}

# select_lines FILE GREP-ARGS...: the lines of FILE grep selects, as a counted scan (pick in
# leak-guard-scan.sh), each ending in a newline. Called in this shell, so a refusal stops the guard.
# The guard selects only lines starting +, never an empty one, so none is lost to pick's trim.
select_lines() {
	local file="$1" text selected
	shift
	text="$(<"$file")" || decode_refuse 'grep could not read a staged binary file'
	pick selected "$text" "$@" || decode_refuse 'grep could not read a staged binary file'
	[ -z "$selected" ] || printf '%s\n' "$selected"
}

# Names how each new blob is read (reading_of's answers, one a line), from the blobs' sizes in file
# $1 and od's bytes of all of them, one after another, on stdin. Every byte must belong to a blob.
readings_of_all() {
	LC_ALL=C awk '
		function next_blob() { while (i <= n && left == 0) {
			print !nul ? "text" : head == "fffe" ? "le-bom" : head == "feff" ? "be-bom" : "utf16"
			left = size[++i]; at = 0; nul = 0; head = "" } }
		NR == FNR { size[++n] = $1 + 0; next }
		!i { i = 1; left = size[1]; next_blob() }
		at > 1 && left > NF { if (index($0, " 00")) nul = 1; left -= NF; next }
		{ for (k = 1; k <= NF; k++) {
			if (i > n) exit bad = 1
			if ($k == "00") nul = 1
			if (at++ < 2) head = head $k
			left--; next_blob() } }
		END { if (!i) { i = 1; left = size[1]; next_blob() } exit bad || i <= n }' "$1" -
}

# Splits the three readings of the files in batch_list, on stdin, at the marker line $1, into each
# file's added lines and its two diffs, as decode_one leaves them: HEAD has none, so all are added. Exits
# 1 unless each reading held every file's end once and all was written (a full disk shows in close()).
split_readings() {
	LC_ALL=C awk -v mark="$1" '
		function put(text, file) { print text >> (dir[k] "/" file); used[file] = 1 }
		function done(file) { if (used[file] && close(dir[k] "/" file) != 0) bad = 1; used[file] = 0 }
		BEGIN { while ((getline name < "batch_list") > 0) dir[++n] = name; k = 1 }
		pass == 3 { exit }
		!pass && last != k { last = k; put("@@ -0,0 +1 @@", "u0"); put("@@ -0,0 +1 @@", "pem") }
		$0 == mark { done("added"); done("u0"); done("pem"); if (++k > n) { k = 1; pass++ } next }
		{ put("+" $0, "added"); put("+" $0, "u0"); put("+" $0, "pem") }
		END { exit !(n && pass == 3 && k == 1 && !bad) }'
}

# Reads the new files that are neither text nor marked UTF-16 together, as decode_one reads each: a
# file costs decode_one about 20 process starts, and a commit of 1,344 audio clips took 25 minutes.
# git writes their blobs out through an index and a git folder of their own, where no attribute,
# filter or line-ending setting applies, and their hashes prove it. A file whose reading is not
# proved complete keeps no added lines, so decode_one reads it: this never refuses and never clears.
decode_together() {
	local index new=() ids='' got kinds=() batch_files=() batch_list='' objects order mark
	local git=(git -c core.autocrlf=false -c core.attributesFile=/dev/null -c core.hooksPath=/dev/null)
	for ((index = 1; index < ${#decoded_names[@]}; index++)); do
		[ -n "${decoded_blobs[index]}" ] || continue
		new+=("$index") && ids="$ids${decoded_blobs[index]}"$'\n' && batch_files+=("$index/staged")
	done
	[ "${#new[@]}" -gt 1 ] || return 0
	# git's own spelling and relative paths, so nothing depends on MSYS converting a path.
	objects="$(git rev-parse --path-format=absolute --git-path objects)" || return 0
	(
		umask 077 && mkdir -p "$decoded/git/refs" && cd "$decoded" || exit 1
		printf 'ref: refs/heads/none\n' >git/HEAD
		[ "${#decoded_blobs[new[0]]}" = 40 ] ||
			printf '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n' >git/config
		export GIT_DIR=git GIT_WORK_TREE=. GIT_INDEX_FILE=git/index \
			GIT_OBJECT_DIRECTORY="$objects" GIT_ATTR_NOSYSTEM=1
		for index in "${new[@]}"; do printf '100644 %s 0\t%s/staged\0' "${decoded_blobs[index]}" "$index"; done | # nonempty: new holds two or more here
			"${git[@]}" update-index -z --index-info && "${git[@]}" checkout-index -a -q || exit 1 # nonempty: git is set with its options above
		printf '%s\n' "${batch_files[@]}" | git hash-object --no-filters --stdin-paths >hashes || exit 1 # nonempty: one entry for each in new
		git cat-file --batch-check='%(objectsize)' <hashes >sizes
	) 2>/dev/null && got="$(<"$decoded/hashes")" && [ "$got"$'\n' = "$ids" ] || return 0
	got="$(in_batches 0 cat | od -An -v -tx1 | readings_of_all "$decoded/sizes")" && scan_lines kinds "$got" || return 0
	[ "${#kinds[@]}" = "${#new[@]}" ] || return 0
	batch_files=()
	for ((index = 0; index < ${#new[@]}; index++)); do
		[ "${kinds[index]}" = utf16 ] || continue
		batch_files+=("${new[index]}/staged" mark) && batch_list="$batch_list${new[index]}"$'\n'
	done
	[ -n "$batch_list" ] || return 0
	printf '%s' "$batch_list" >"$decoded/batch_list" || return 0
	# Between two files stands a line no file can hold, since it is made up now. iconv ends each file
	# by itself, so no character spans two; where it stops at the first bad one, marks are missing.
	mark="end of file $RANDOM$RANDOM$RANDOM ${decoded##*/}"
	for order in UTF-16LE UTF-16BE plain; do
		if [ "$order" = plain ]; then
			printf '\n%s\n' "$mark" >"$decoded/mark" && in_batches 0 cat | plain_text || exit 1
			continue
		fi
		printf '\n%s\n' "$mark" | iconv -f UTF-8 -t "$order" >"$decoded/mark" || exit 1
		in_batches 1 iconv -c -f "$order" -t UTF-8 2>/dev/null || exit 1
	done | plain_lines | (cd "$decoded" && split_readings "$mark") || {
		while IFS= read -r index; do rm -f "$decoded/$index/"{added,u0,pem} || decode_refuse 'rm failed'; done <"$decoded/batch_list"
		return 0
	}
	echo "leak-guard: $((${#batch_files[@]} / 2)) new binary files were scanned as plain text and as UTF-16 in both byte orders" >&2
	return 0
}

# Every binary staged file, by number from 1: its path, and its blob id when HEAD has no version at
# that path ('' when it has). Both listings come from the same diff without renames, so a renamed or
# copied file is new here, and they name the same files in the same order; anything else refuses.
decoded_names=('')
decoded_blobs=('')
list_binaries() {
	local counts meta path
	while IFS= read -r -d '' counts <&3; do
		IFS= read -r -d '' meta <&4 && IFS= read -r -d '' path <&4 || return 1
		[ "${counts#*$'\t'*$'\t'}" = "$path" ] || return 1
		case "$counts" in -$'\t'-$'\t'*) ;; *) continue ;; esac
		decoded_names+=("$path")
		case "$meta" in *' A') meta="${meta% A}" && decoded_blobs+=("${meta##* }") ;; *) decoded_blobs+=('') ;; esac
	done 3<"$decoded/numstat" 4<"$decoded/raw"
	return 0
}

# Reads file $1 of the list alone: its staged blob, compared with HEAD's when there is one.
decode_one() {
	local dir="$decoded/$1" file="${decoded_names[$1]}" safe reading head_reading
	safe="$(printf '%s' "$file" | LC_ALL=C tr '\000-\037\177' '?')"
	(umask 077 && mkdir -p "$dir")
	git cat-file blob ":$file" >"$dir/staged" || decode_refuse "git could not read $safe"
	# reading_of runs in a subshell here, so its refusal is passed on, and no reading is no pass.
	reading="$(reading_of "$dir/staged")" || exit 1
	[ -n "$reading" ] || decode_refuse "$safe could not be classified"
	read_blob "$dir/staged" "$reading" >"$dir/new" || decode_refuse "$safe is UTF-16 and could not be decoded"
	# A file with no HEAD version at its path (added, renamed or copied) is compared against
	# nothing, so all of it is scanned. An older version the guard cannot read is treated the same.
	: >"$dir/old"
	if git cat-file -e "HEAD:$file" 2>/dev/null && git cat-file blob "HEAD:$file" >"$dir/head"; then
		head_reading="$(reading_of "$dir/head")" || exit 1
		read_blob "$dir/head" "$head_reading" >"$dir/old" || : >"$dir/old"
	fi
	added_diff 0 "$dir/old" "$dir/new" "$dir/u0"
	select_lines "$dir/u0" -E '^\+' >"$dir/added"
	added_diff 1 "$dir/old" "$dir/new" "$dir/pem"
	[ "$reading" = utf16 ] && echo "leak-guard: $safe is binary; it was scanned as plain text and as UTF-16 in both byte orders" >&2
	return 0
}

# Reads every staged file git calls binary into a folder of its own under $decoded (its added lines,
# and its diff with one line of context for the PEM walk), and collects those in decoded_added and
# decoded_pem, each file's PEM diff behind a boundary line so no two files' lines are adjacent.
# Refuses when git cannot list or read a blob, or a marked UTF-16 file does not decode.
decoded=''
decoded_added=''
decoded_pem=''
decode_staged_binaries() {
	local index last names=() pems=()
	decoded="$(umask 077 && mktemp -d)"
	# The directive stays directly above its command (a test inserts a line above it).
	# shellcheck disable=SC2154 # scanned is set by leak-guard.sh, nonempty: it starts as (.)
	git diff --cached --numstat -z --no-textconv --no-renames --diff-filter=ACMRT -- "${scanned[@]}" >"$decoded/numstat" ||
		decode_refuse 'git could not list the staged binary files'
	git diff --cached --raw -z --no-abbrev --no-renames --diff-filter=ACMRT -- "${scanned[@]}" >"$decoded/raw" || # nonempty: scanned starts as (.)
		decode_refuse 'git could not list the staged binary files'
	list_binaries || decode_refuse 'the staged binary files could not be listed'
	last=$((${#decoded_names[@]} - 1))
	# Whatever it leaves without added lines is read alone.
	decode_together
	printf '@@ binary file boundary @@\n' >"$decoded/boundary"
	for ((index = 1; index <= last; index++)); do
		[ -f "$decoded/$index/added" ] || decode_one "$index"
		names+=("$index/added")
		pems+=(boundary "$index/pem")
	done
	# shellcheck disable=SC2034 # leak-guard.sh reads both
	if ! decoded_added=$'\n'"$(joined ${names[@]+"${names[@]}"})" || ! decoded_pem=$'\n'"$(joined ${pems[@]+"${pems[@]}"})"; then decode_refuse 'the decoded lines could not be collected'; fi
	return 0
}

# The decoded folder of staged file $1, or nothing when it was not decoded.
decoded_dir_of() {
	local index
	[ -n "$decoded" ] || return 0
	for ((index = 1; index < ${#decoded_names[@]}; index++)); do
		if [ "${decoded_names[index]}" = "$1" ]; then
			printf '%s' "$decoded/$index"
			return 0
		fi
	done
}

# "<file> <line>" for each added line of a decoded file that holds a private name, the file by its
# number in the list. Every diff stands behind a header line, so the files are counted as
# numbered_additions counts a patch's and all are searched at once: a search for each took 0.8 s a file.
decoded_hits() {
	local index rows files=()
	printf 'diff --git \n' >"$decoded/header" || exit 1
	for ((index = 1; index < ${#decoded_names[@]}; index++)); do files+=(header "$index/u0"); done
	rows="$(joined ${files[@]+"${files[@]}"} | numbered_additions)" || exit 1
	private_hits "$rows"
}
