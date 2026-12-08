# tmux window names come from the shell, not from tmux: pane_current_command only
# reports the executable a command ends up running (pi reports as "node"), and
# tmux never sees the typed command line. preexec does.

_tmux_rename_current_window() {
  [[ -n $TMUX && -n $1 ]] || return 0
  tmux rename-window -t "$TMUX_PANE" "$1" 2>/dev/null
}

_tmux_name_on_command() {
  local command_word=${1[(w)1]}
  _tmux_rename_current_window "${command_word}:${PWD:t}"
}

_tmux_name_on_prompt() {
  _tmux_rename_current_window "${PWD:t}"
}

# $+commands[tmux] keeps this inert when tmux is not installed, or when `tmux`
# only resolves to a shell function/alias wrapper rather than the executable.
if [[ -n $TMUX ]] && (( $+commands[tmux] )); then
  autoload -Uz add-zsh-hook
  add-zsh-hook preexec _tmux_name_on_command
  add-zsh-hook precmd _tmux_name_on_prompt
fi
