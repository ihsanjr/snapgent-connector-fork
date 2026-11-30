#!/usr/bin/env python3
"""VS Code MCP entrypoint delegating to the unified ide_mcp.py implementation."""

import sys
from pathlib import Path
from typing import List, Optional

import ide_mcp

PROFILE = ide_mcp.VSCODE_PROFILE
TOOLS = ide_mcp.build_tools(PROFILE)


def _vscode_storage_paths() -> List[Path]:
    return ide_mcp.storage_paths_for(PROFILE)


def _vscode_active_folder() -> Optional[Path]:
    return ide_mcp.active_folder_for(PROFILE, storage_paths=_vscode_storage_paths())


def _snapgent_active_workspace(expected_ide: str = "vscode") -> Optional[Path]:
    return ide_mcp.snapgent_active_workspace(expected_ide)


def get_root() -> Path:
    return ide_mcp.resolve_workspace_root(PROFILE)


_SERVER = ide_mcp.IDEMCPServer(PROFILE, root_resolver=lambda: get_root())

normalize_target = ide_mcp.normalize_target
get_workspace_info = _SERVER.get_workspace_info
get_diagnostics = _SERVER.get_diagnostics
get_project_info = _SERVER.get_project_info
list_dir = _SERVER.list_dir
list_tree = _SERVER.list_tree
find_files = _SERVER.find_files
search_files = _SERVER.search_files
read_file = _SERVER.read_file
read_files = _SERVER.read_files
read_file_lines = _SERVER.read_file_lines
get_file_info = _SERVER.get_file_info
get_file_outline = _SERVER.get_file_outline
create_file = _SERVER.create_file
write_binary_file = _SERVER.write_binary_file
write_file = _SERVER.write_file
edit_file = _SERVER.edit_file
create_directory = _SERVER.create_directory
move_file = _SERVER.move_file
copy_file = _SERVER.copy_file
git_status = _SERVER.git_status
git_diff = _SERVER.git_diff
git_log = _SERVER.git_log
git_branches = _SERVER.git_branches
delete_file = _SERVER.delete_file
apply_patch = _SERVER.apply_patch
git_add = _SERVER.git_add
git_commit = _SERVER.git_commit
run_command = _SERVER.run_command
run_project_script = _SERVER.run_project_script
run_tests = _SERVER.run_tests
tool_dispatch = _SERVER.tool_dispatch
handle_request = _SERVER.handle_request
send_message = ide_mcp.send_message

if __name__ == "__main__":
    _SERVER.serve_stdio()
