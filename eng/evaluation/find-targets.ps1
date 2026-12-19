$entries = @()
$plugins = @()
. (Join-Path $PWD "eng/evaluation/path-safety.ps1")
. (Join-Path $PWD "eng/evaluation/change-classification.ps1")
if (Test-Path "agentic-workflows") {
  . (Join-Path $PWD "eng/evaluation/workflow-targets.ps1")
}

# Build matrix entries for a full-plugin evaluation, sharding skills
# that have eval specs by the optional `executionShard:` metadata key
# under the top-level `tags` mapping in tests/<plugin>/<skill>/eval.yaml.
# Untagged evals fall into a
# synthetic "default" bucket. Plugins with all skills in one bucket
# produce a single entry (unchanged behavior); plugins with multiple
# buckets fan out into one matrix entry per shard so each shard
# runs on a fresh GitHub-hosted runner. This is the mitigation for
# MCP-heavy plugins like dotnet-msbuild, where cumulative runner
# resource usage across ~90 min of continuous MCP traffic
# consistently triggered host-level termination.
function Get-EvalExecutionShard {
  param([string]$evalPath)

  $inTopLevelTags = $false
  foreach ($line in Get-Content -LiteralPath $evalPath) {
    if ($line -match '^\s*(?:#.*)?$') { continue }
    if ($inTopLevelTags -and
        $line -match '^\s+executionShard:\s*[\x27"]?([\w.\-]+)') {
      return $Matches[1]
    }
    # Only column-zero keys can enter or leave the top-level tags mapping.
    if ($line -match '^(?<key>[A-Za-z_][\w-]*):(?:\s|$)') {
      $inTopLevelTags = $Matches["key"] -eq "tags"
      continue
    }
  }
  return "default"
}

function Get-PluginShardEntries {
  param(
    [string]$plugin,
    [string]$contentRoot = ".",
    [string[]]$selectedSkills = @()
  )
  $skillsDir = "plugins/$plugin/skills"
  $skillsRoot = Join-Path $contentRoot $skillsDir
  $singleEntry = @{
    name = $plugin
    plugin = $plugin
    target_kind = "skill"
    skills_path = $skillsDir
    agents_path = ""
    eval_path = ""
  }
  if (-not (Test-Path $skillsRoot)) {
    return @()
  }
  $skillDirs = @(Get-ChildItem -Path $skillsRoot -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name | Select-Object -ExpandProperty Name)
  if ($selectedSkills.Count -gt 0) {
    $selected = @{}
    foreach ($skill in $selectedSkills) { $selected[$skill] = $true }
    $skillDirs = @($skillDirs | Where-Object { $selected.ContainsKey($_) })
  }
  if ($skillDirs.Count -eq 0) {
    return @()
  }
  $shardGroups = @{}
  $evalSkills = @()
  foreach ($skill in $skillDirs) {
    $evalPath = Join-Path $contentRoot "tests" $plugin $skill "eval.yaml"
    if (-not (Test-Path $evalPath)) { continue }
    $evalSkills += $skill
    $shard = Get-EvalExecutionShard -evalPath $evalPath
    if (-not $shardGroups.ContainsKey($shard)) { $shardGroups[$shard] = @() }
    $shardGroups[$shard] += $skill
  }
  if ($shardGroups.Count -eq 0) { return @() }
  if ($shardGroups.Count -le 1) {
    if ($selectedSkills.Count -gt 0) {
      $paths = ($evalSkills | ForEach-Object { "$skillsDir/$_" }) -join ' '
      $name = if ($evalSkills.Count -eq 1) { "$plugin--$($evalSkills[0])" } else { $plugin }
      return @(@{
        name = $name
        plugin = $plugin
        target_kind = "skill"
        skills_path = $paths
        agents_path = ""
        eval_path = ""
      })
    }
    return @($singleEntry)
  }
  return @($shardGroups.Keys | Sort-Object | ForEach-Object {
    $shardName = $_
    $paths = ($shardGroups[$shardName] | ForEach-Object { "$skillsDir/$_" }) -join ' '
    @{
      name = "$plugin--shard-$shardName"
      plugin = $plugin
      target_kind = "skill"
      skills_path = $paths
      agents_path = ""
      eval_path = ""
    }
  })
}

# tests/<plugin>/isolated-dependencies.json changes what the isolated (skilled)
# arm stages for each consumer skill, so a manifest edit, or an edit to a
# declared dependency bundle, affects those consumers. Read both sides of the
# diff so removed mappings still select their consumer. Returns plugin/skill
# pairs. Invalid manifests fail closed rather than silently selecting nothing.
function Get-IsolatedDependencyConsumers {
  param(
    [string[]]$ChangedFiles,
    [string]$BaseCommit,
    [string]$HeadCommit
  )
  $namePattern = '^[A-Za-z0-9][A-Za-z0-9._-]*\z'
  $changedManifestPlugins = @($ChangedFiles | ForEach-Object {
    if ($_ -match '^tests/([^/]+)/isolated-dependencies\.json$') { $Matches[1] }
  })
  $changedEvalPlugins = @($ChangedFiles | ForEach-Object {
    if ($_ -cmatch '^tests/([^/]+)/(?!agent\.)[^/]+/eval\.yaml$') { $Matches[1] }
  })
  $changedSkillsByPlugin = @{}
  foreach ($file in $ChangedFiles) {
    if ($file -match '^plugins/([^/]+)/skills/([^/]+)/') {
      if (-not $changedSkillsByPlugin.ContainsKey($Matches[1])) {
        $changedSkillsByPlugin[$Matches[1]] = @()
      }
      $changedSkillsByPlugin[$Matches[1]] += $Matches[2]
    }
  }
  $plugins = @($changedManifestPlugins + $changedEvalPlugins + @($changedSkillsByPlugin.Keys) | Sort-Object -Unique)
  $pairs = @()
  foreach ($plugin in $plugins) {
    $manifestPath = "tests/$plugin/isolated-dependencies.json"
    foreach ($commit in @($BaseCommit, $HeadCommit)) {
      git cat-file -e "${commit}:$manifestPath" 2>$null
      if ($LASTEXITCODE -ne 0) { continue }
      $raw = (git show "${commit}:$manifestPath") -join "`n"
      if ($LASTEXITCODE -ne 0) {
        throw "Could not read $manifestPath at $commit."
      }
      try {
        [System.Text.Json.JsonDocument]::Parse([string]$raw).Dispose()
        $manifest = $raw | ConvertFrom-Json -AsHashtable -NoEnumerate -ErrorAction Stop
      } catch {
        throw "Invalid $manifestPath at ${commit}: $($_.Exception.Message)"
      }
      if ($manifest -isnot [System.Collections.IDictionary] -or $manifest.Count -eq 0) {
        throw "Invalid $manifestPath at ${commit}: expected a nonempty skill-to-dependency mapping."
      }
      foreach ($consumer in $manifest.Keys) {
        $dependencies = @($manifest[$consumer])
        $names = @($consumer) + $dependencies
        foreach ($name in $names) {
          if ($name -isnot [string] -or $name -notmatch $namePattern -or $name.Contains('..')) {
            throw "Invalid $manifestPath at ${commit}: invalid skill name '$name'."
          }
        }
        if ($consumer.StartsWith('agent.', [StringComparison]::Ordinal)) {
          throw "Invalid $manifestPath at ${commit}: unknown consumer skill eval '$consumer'."
        }
        foreach ($path in @("plugins/$plugin/skills/$consumer/SKILL.md", "tests/$plugin/$consumer/eval.yaml")) {
          git cat-file -e "${commit}:$path" 2>$null
          if ($LASTEXITCODE -ne 0) {
            throw "Invalid $manifestPath at ${commit}: unknown consumer skill eval '$consumer' (missing $path)."
          }
        }
        if ($manifest[$consumer] -isnot [array] -or $dependencies.Count -eq 0 -or
            $consumer -cin $dependencies -or
            $dependencies.Count -ne @($dependencies | Sort-Object -CaseSensitive -Unique).Count) {
          throw "Invalid $manifestPath at ${commit}: expected distinct sibling dependencies for '$consumer'."
        }
        foreach ($dependency in $dependencies) {
          git cat-file -e "${commit}:plugins/$plugin/skills/$dependency/SKILL.md" 2>$null
          if ($LASTEXITCODE -ne 0) {
            throw "Invalid $manifestPath at ${commit}: unknown dependency skill '$dependency' for '$consumer'."
          }
        }
        $dependencyChanged = $changedSkillsByPlugin.ContainsKey($plugin) -and
          @($dependencies | Where-Object { $_ -in $changedSkillsByPlugin[$plugin] }).Count -gt 0
        if (($plugin -in $changedManifestPlugins) -or $dependencyChanged) {
          $pairs += "$plugin/$consumer"
        }
      }
    }
  }
  return @($pairs | Sort-Object -Unique)
}

function Resolve-AgentEvalPath {
  param(
    [string]$plugin,
    [string]$agent,
    [string]$contentRoot = "."
  )
  $testsRoot = Join-Path $contentRoot "tests" $plugin
  $candidates = @(
    (Join-Path $testsRoot "agent.$agent" "eval.yaml"),
    (Join-Path $testsRoot $agent "eval.yaml")
  )
  if (Test-Path $testsRoot) {
    foreach ($subDir in Get-ChildItem -Path $testsRoot -Directory -ErrorAction SilentlyContinue) {
      $candidates += Join-Path $subDir.FullName "agent.$agent" "eval.yaml"
      $candidates += Join-Path $subDir.FullName $agent "eval.yaml"
    }
  }
  foreach ($candidate in $candidates) {
    if (Test-Path $candidate) {
      return [IO.Path]::GetRelativePath(
        [IO.Path]::GetFullPath($contentRoot),
        [IO.Path]::GetFullPath($candidate)
      ).Replace('\', '/')
    }
  }
  return $null
}

function Get-PluginAgentEntries {
  param(
    [string]$plugin,
    [string]$contentRoot = ".",
    [string[]]$selectedAgents = @()
  )
  $pluginRoot = [IO.Path]::GetFullPath((Join-Path $contentRoot "plugins" $plugin))
  $manifestPath = Join-Path $pluginRoot "plugin.json"
  if (-not (Test-Path $pluginRoot -PathType Container)) {
    return @()
  }
  if (-not (Test-Path $manifestPath -PathType Leaf)) {
    throw "Cannot discover agents for '$plugin': plugin.json is missing."
  }
  $manifestContent = Get-Content $manifestPath -Raw
  $normalizedManifest = Get-ManifestWithoutVersion `
    -Content $manifestContent -Label $manifestPath
  if ($null -eq $normalizedManifest) {
    throw "Cannot discover agents for '$plugin': plugin.json is invalid."
  }
  $manifest = $manifestContent | ConvertFrom-Json
  $declaredPaths = @($manifest.agents | Where-Object { -not [string]::IsNullOrWhiteSpace("$_") })
  if ($declaredPaths.Count -eq 0) { $declaredPaths = @("./agents/") }

  $agentFiles = @()
  foreach ($declaredPath in $declaredPaths) {
    $candidate = [IO.Path]::GetFullPath((Join-Path $pluginRoot "$declaredPath"))
    $pluginPrefix = $pluginRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (-not $candidate.StartsWith($pluginPrefix, [StringComparison]::Ordinal)) {
      Write-Warning "Skipping agent path outside plugin '$plugin': $declaredPath"
      continue
    }
    if (-not (Test-Path $candidate)) { continue }
    if (Test-PathHasReparsePoint -allowedRoot $pluginRoot -path $candidate) {
      throw "Agent path '$declaredPath' contains a symbolic link or reparse point"
    }
    if (Test-Path $candidate -PathType Container) {
      $agentFiles += Get-ChildItem -Path $candidate -Filter "*.agent.md" -File -ErrorAction SilentlyContinue
    } elseif ((Test-Path $candidate -PathType Leaf) -and $candidate.EndsWith(".agent.md", [StringComparison]::OrdinalIgnoreCase)) {
      $agentFiles += Get-Item $candidate
    }
  }

  $selected = @{}
  foreach ($agent in $selectedAgents) { $selected[$agent] = $true }
  return @($agentFiles |
    Sort-Object FullName -Unique |
    Sort-Object Name |
    ForEach-Object {
      $agent = $_.Name -replace '\.agent\.md$', ''
      if (Test-PathHasReparsePoint -allowedRoot $pluginRoot -path $_.FullName) {
        throw "Agent file '$($_.FullName)' contains a symbolic link or reparse point"
      }
      $evalPath = Resolve-AgentEvalPath -plugin $plugin -agent $agent -contentRoot $contentRoot
      if ($evalPath -and
          ($selectedAgents.Count -eq 0 -or $selected.ContainsKey($agent))) {
        $agentPath = [IO.Path]::GetRelativePath(
          [IO.Path]::GetFullPath($contentRoot),
          [IO.Path]::GetFullPath($_.FullName)
        ).Replace('\', '/')
        @{
          name = "$plugin--agent.$agent"
          plugin = $plugin
          target_kind = "agent"
          skills_path = ""
          agents_path = $agentPath
          eval_path = $evalPath
        }
      }
    })
}

if ("$env:GATE_PR_NUMBER" -ne "") {
  # Single-PR run (/evaluate comment, /evaluate review, or the
  # evaluate-now label): detect individual changed skills against the
  # exact commit the gate bound this run to. Never re-resolve the live
  # branch head here; always use the gate-bound SHA.
  $base = "$env:GATE_BASE_SHA"
  $head = "$env:GATE_HEAD_SHA"

  # Use a worktree so Test-Path checks are against the bound commit's
  # content (present in the local repo via the refs/pull fetch above).
  # Fail closed: if the bound commit cannot be checked out (e.g. it is
  # no longer present in the repo), stop here rather than continue and
  # report success for a commit we did not actually evaluate.
  $contentRoot = Join-Path ([IO.Path]::GetTempPath()) "evaluation-pr-$([Guid]::NewGuid().ToString('N'))"
  git worktree add $contentRoot "$env:GATE_HEAD_SHA"
  if ($LASTEXITCODE -ne 0) {
    throw "Bound commit $env:GATE_HEAD_SHA could not be checked out (it may no longer be present). Failing closed."
  }
  try {
  $mergeBase = git merge-base $base $head
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace("$mergeBase")) {
    throw "Could not determine a merge base for '$base' and '$head'."
  }
  $diffFile = [System.IO.Path]::GetTempFileName()
  try {
    git diff --no-renames --name-only -z --diff-filter=ACMRD "--output=$diffFile" $mergeBase $head
    if ($LASTEXITCODE -ne 0) {
      throw "Could not enumerate changed files for '$mergeBase..$head'."
    }
    $changedFiles = [System.IO.File]::ReadAllText($diffFile).Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)
  } finally {
    [System.IO.File]::Delete($diffFile)
  }
  $manifestChanges = @(Get-PluginManifestChanges `
    -ChangedFiles $changedFiles -BaseCommit $mergeBase -HeadCommit $head)
  $changedManifestPlugins = @($manifestChanges |
    Where-Object { $_.Kind -eq "Behavior" } |
    Select-Object -ExpandProperty Plugin)
  foreach ($plugin in $changedManifestPlugins) {
    $pluginRoot = Join-Path $contentRoot "plugins" $plugin
    if (-not (Test-Path $pluginRoot -PathType Container)) {
      continue
    }
    $manifestPath = Join-Path $pluginRoot "plugin.json"
    if (-not (Test-Path $manifestPath -PathType Leaf)) {
      throw "Changed root manifest for '$plugin' is missing at the evaluated head; target discovery cannot enumerate the production surface."
    }
    $normalizedManifest = Get-ManifestWithoutVersion `
      -Content (Get-Content $manifestPath -Raw) -Label $manifestPath
    if ($null -eq $normalizedManifest) {
      throw "Changed root manifest for '$plugin' is invalid; target discovery cannot enumerate the production surface."
    }
  }

  # Check if any changed files are in infrastructure paths. The native
  # custom-agent lane executes eng/skill-validator/src, so those source
  # changes are evaluation infrastructure changes.
  $hasInfraChanges = $changedFiles |
    Where-Object {
      ($_ -match '^eng/vally-adapter/') -or
      ($_ -match '^eng/evaluation-tools/') -or
      ($_ -match '^eng/run-skill-evals\.sh$') -or
      ($_ -match '^eng/evaluation/(?:change-classification|find-targets|path-safety|workflow-targets)\.ps1$') -or
      ($_ -match '^eng/evaluation/nuget\.config$') -or
      ($_ -match '^eng/skill-validator/src/') -or
      ($_ -match '^eng/skill-validator/Directory\.Build\.props$') -or
      ($_ -match '^global\.json$') -or
      ($_ -match '^dotnet-skills\.experiment\.yaml$') -or
      $_ -match '^\.github/workflows/(evaluation|evaluation-run)\.yml$'
    } |
    Select-Object -First 1

  # Also check for skill, agent, and test changes so we don't lose them.
  $hasSkillChanges = $changedFiles |
    Where-Object { $_ -match '^(?:plugins/[^/]+/skills/[^/]+/|plugins/[^/]+/(?:[^/]+/)*[^/]+\.agent\.md$|tests/[^/]+/[^/]+/|tests/[^/]+/isolated-dependencies\.json$|tests/agentic-workflows/|agentic-workflows/|\.github/graders/)' } |
    Select-Object -First 1
  if ($changedManifestPlugins.Count -gt 0) {
    $hasSkillChanges = $true
  }

  if ($hasInfraChanges -and -not $hasSkillChanges) {
    echo "is_infra=true" >> $env:GITHUB_OUTPUT
    # Infrastructure changes use fixed, validated sentinels for the Vally,
    # native-agent, and agentic-workflow lanes. Running every eval in these
    # large collections makes infrastructure validation depend on unrelated
    # suite health.
    $infraCanarySkills = [ordered]@{
      "dotnet" = "csharp-refactoring"
      "dotnet-msbuild" = "build-perf-diagnostics"
      "dotnet-test" = "dotnet-test-runner"
    }
    $infraCanaryPlugins = @($infraCanarySkills.Keys)
    $entries = @($infraCanarySkills.GetEnumerator() | ForEach-Object {
      $plugin = $_.Key
      $skill = $_.Value
      $skillEntries = @(Get-PluginShardEntries `
        -plugin $plugin -contentRoot $contentRoot -selectedSkills @($skill))
      if ($skillEntries.Count -ne 1) {
        throw "Infrastructure canary '$plugin/$skill' does not resolve to exactly one skill evaluation entry."
      }
      if ($plugin -eq "dotnet-test") {
        $skillEntries[0].canary_stimuli = @(
          "Preserve the runner for a classic packages.config project",
          "Exclude slow integration tests on VSTest MSTest",
          "Keep MTP coverage arguments behind the separator in SDK 10 VSTest mode",
          "Enable diagnostic logs for a native MTP project",
          "Filter xUnit v3 tests by class on MTP",
          "Exclude a TUnit category with treenode-filter",
          "Use the repository unit-test entry point",
          "SDK 10 VSTest mode bridges to an MSTest.Sdk MTP project",
          "SDK 9 runner without bridge remains on VSTest",
          "Negative: VSTest project cannot use MTP hot reload",
          "Distinguish partially covered branches from covered lines",
          "Recompute complexity instead of trusting a stale source comment"
        )
      }
      $skillEntries
    })
    $infraAgentPlugin = "dotnet-msbuild"
    $infraAgent = "build-perf"
    $agentEntries = @(Get-PluginAgentEntries `
      -plugin $infraAgentPlugin -contentRoot $contentRoot `
      -selectedAgents @($infraAgent))
    if ($agentEntries.Count -ne 1) {
      throw "Infrastructure canary '$infraAgentPlugin/agent.$infraAgent' does not resolve to exactly one agent evaluation entry."
    }
    $entries += $agentEntries
    $infraWorkflowPackage = "build-failure-analysis"
    try {
      $workflowEntries = @(Get-WorkflowEntries `
        -contentRoot $contentRoot -selectedPackages @($infraWorkflowPackage))
    } catch {
      throw "Infrastructure canary 'agentic-workflows/$infraWorkflowPackage' could not be resolved: $($_.Exception.Message)"
    }
    if ($workflowEntries.Count -ne 1) {
      throw "Infrastructure canary 'agentic-workflows/$infraWorkflowPackage' does not resolve to exactly one workflow evaluation entry."
    }
    $entries += $workflowEntries
    $selectedCanaryPlugins = @($entries |
      Select-Object -ExpandProperty plugin -Unique)
    $missingCanaryPlugins = @($infraCanaryPlugins |
      Where-Object { $_ -notin $selectedCanaryPlugins })
    if ($missingCanaryPlugins.Count -gt 0) {
      throw "Infrastructure canary plugins are unavailable: $($missingCanaryPlugins -join ', ')."
    }
    $canaryNames = @($infraCanarySkills.GetEnumerator() |
      ForEach-Object { "$($_.Key)/$($_.Value)" })
    Write-Host "Infrastructure changes detected, evaluating fixed Vally canaries: $($canaryNames -join ', '); native agent canary: $infraAgentPlugin/agent.$infraAgent; workflow canary: agentic-workflows/$infraWorkflowPackage."
  } else {
    # Extract unique plugin/skill pairs from changed skill sources and
    # non-agent eval directories.
    $changedPairs = @($changedFiles |
      Where-Object {
        $_ -match '^plugins/([^/]+)/skills/([^/]+)/' -or
        ($_ -match '^tests/([^/]+)/([^/]+)/' -and $Matches[2] -notlike 'agent.*')
      } |
      ForEach-Object {
        if ($_ -match '^plugins/([^/]+)/skills/([^/]+)/') {
          "$($Matches[1])/$($Matches[2])"
        } elseif ($_ -match '^tests/([^/]+)/([^/]+)/') {
          "$($Matches[1])/$($Matches[2])"
        }
      } |
      Sort-Object -Unique)
    $isolatedConsumerPairs = @(Get-IsolatedDependencyConsumers `
      -ChangedFiles $changedFiles -BaseCommit $mergeBase -HeadCommit $head)
    if ($isolatedConsumerPairs.Count -gt 0) {
      Write-Host "Isolated dependency changes select consumers: $($isolatedConsumerPairs -join ', ')."
      $changedPairs = @($changedPairs + $isolatedConsumerPairs | Sort-Object -Unique)
    }

    $changedAgentSourcePlugins = @($changedFiles |
      ForEach-Object {
        if ($_ -match '^plugins/([^/]+)/(?:[^/]+/)*[^/]+\.agent\.md$') {
          $Matches[1]
        }
      } |
      Where-Object { $_ } |
      Sort-Object -Unique)
    $changedSkillSourcePlugins = @($changedFiles |
      ForEach-Object {
        if ($_ -match '^plugins/([^/]+)/skills/[^/]+/') {
          $Matches[1]
        }
      } |
      Where-Object { $_ } |
      Sort-Object -Unique)
    $changedTestPlugins = @($changedFiles |
      ForEach-Object {
        if ($_ -match '^tests/([^/]+)/') { $Matches[1] }
      } |
      Where-Object { $_ } |
      Sort-Object -Unique)

    # Filter to skills that have a SKILL.md and a tests directory,
    # then group the changed skills by plugin and apply the same
    # executionShard bucketing used by schedule/full-plugin runs.
    $changedSkillsByPlugin = @{}
    $changedPairs | ForEach-Object {
      $parts = $_ -split '/'
      $plugin = $parts[0]
      $skill = $parts[1]
      $skillMd = Join-Path $contentRoot "plugins" $plugin "skills" $skill "SKILL.md"
      $testsDir = Join-Path $contentRoot "tests" $plugin
      if ((Test-Path $skillMd) -and (Test-Path $testsDir)) {
        if (-not $changedSkillsByPlugin.ContainsKey($plugin)) { $changedSkillsByPlugin[$plugin] = @() }
        $changedSkillsByPlugin[$plugin] += $skill
      }
    }
    $entries = @($changedSkillsByPlugin.Keys |
      Where-Object { $_ -notin $changedManifestPlugins } |
      Sort-Object |
      ForEach-Object {
      $plugin = $_
      Get-PluginShardEntries -plugin $plugin -contentRoot $contentRoot -selectedSkills ($changedSkillsByPlugin[$plugin] | Sort-Object -Unique)
    })
    $entries += @($changedManifestPlugins | ForEach-Object {
      Get-PluginShardEntries -plugin $_ -contentRoot $contentRoot
    })

    $agentPlugins = @(
      $changedAgentSourcePlugins + $changedSkillSourcePlugins + $changedManifestPlugins + $changedTestPlugins |
        Where-Object { $_ -ne 'agentic-workflows' } |
        Sort-Object -Unique)
    $entries += @($agentPlugins | ForEach-Object {
      $plugin = $_
      # Any agent source can be a declared dependency of another evaluated
      # agent. Skills and shared test fixtures can also be dependencies, and
      # manifest changes alter the production registration surface. Rerun
      # every agent eval in an affected plugin rather than miss an indirect edge.
      Get-PluginAgentEntries -plugin $plugin -contentRoot $contentRoot
    })
  }

  $workflowChanges = @($changedFiles | Where-Object {
    $_ -match '^(agentic-workflows/|tests/agentic-workflows/|\.github/graders/)'
  })
  if ($workflowChanges.Count -gt 0) {
    $allWorkflows = $workflowChanges | Where-Object {
      $_ -match '^agentic-workflows/[^/]+$|^\.github/graders/|^tests/agentic-workflows/(?:[^/]+$|graders/|_)'
    } | Select-Object -First 1
    if ($allWorkflows) {
      $entries += @(Get-WorkflowEntries -contentRoot $contentRoot)
    } else {
      $selectedPackages = @($workflowChanges | ForEach-Object {
        if ($_ -match '^(?:agentic-workflows|tests/agentic-workflows)/([^/]+)/') {
          $Matches[1]
        }
      } | Sort-Object -Unique | Where-Object {
        $sourceDir = Join-Path $contentRoot "agentic-workflows" $_
        $testsDir = Join-Path $contentRoot "tests" "agentic-workflows" $_
        (Test-Path $sourceDir -PathType Container) -or
        (Test-Path $testsDir -PathType Container)
      })
      if ($selectedPackages.Count -gt 0) {
        $entries += @(Get-WorkflowEntries -contentRoot $contentRoot -selectedPackages $selectedPackages)
      }
    }
  }
  } finally {
    git worktree remove $contentRoot --force
    if ($LASTEXITCODE -ne 0) { throw "Failed to remove evaluation worktree '$contentRoot'" }
  }
} else {
  # Schedule and workflow_dispatch: evaluate full plugins.
  # Schedule covers everything; workflow_dispatch can optionally
  # narrow to a single plugin via the `plugin` input for ad-hoc
  # smoke tests without committing to main.
  $dispatchPlugin = "$env:INPUT_PLUGIN"
  if ("$env:EVAL_EVENT_NAME" -eq "workflow_dispatch" -and $dispatchPlugin) {
    # Restrict to a simple directory-name shape before any path
    # construction, so values like '../foo' or 'foo/bar' cannot
    # traverse outside plugins/ or tests/.
    if ($dispatchPlugin -notmatch '^[a-zA-Z0-9._-]+$') {
      throw "workflow_dispatch input plugin='$dispatchPlugin' must match ^[a-zA-Z0-9._-]+$ (single directory name, no path separators)"
    }
    if ($dispatchPlugin -ne "agentic-workflows" -and (-not (Test-Path (Join-Path "plugins" $dispatchPlugin "plugin.json")) -or
        -not (Test-Path (Join-Path "tests" $dispatchPlugin)))) {
      throw "workflow_dispatch input plugin='$dispatchPlugin' is not a valid plugin (must have plugin.json and tests/<name>)"
    }
    $plugins = @($dispatchPlugin)
    Write-Host "workflow_dispatch: evaluating only $dispatchPlugin"
  } else {
    $plugins = @(Get-ChildItem -Path "plugins" -Directory |
      Where-Object {
        (Test-Path (Join-Path $_.FullName "plugin.json")) -and
        (Test-Path (Join-Path "tests" $_.Name))
      } |
      Select-Object -ExpandProperty Name)
  }
  $entries = @($plugins | ForEach-Object {
    if ($_ -ne "agentic-workflows") {
      Get-PluginShardEntries -plugin $_
      Get-PluginAgentEntries -plugin $_
    }
  })
  if (Test-Path "agentic-workflows") {
    if (-not $dispatchPlugin -or $dispatchPlugin -eq "agentic-workflows") {
      $entries += @(Get-WorkflowEntries)
    }
  }
}
# Only plugins represented by a non-empty eval entry are downstream
# publication targets.
$plugins = @($entries | ForEach-Object { $_.plugin } | Sort-Object -Unique)

# ---- Cross-family model dimension (IMPACT-ANALYSIS.md §10) ----------
# Resolve a matrix profile, then expand each plugin/shard entry across
# the selected executor models, attaching a cross-family primary judge
# (judge is never the same MODEL as the executor, and cross-family
# where possible). Every trigger resolves to a
# cross-family profile: the DEFAULT models are the floor (every PR
# gate and every scheduled day a heavier tier does not occupy), and
# heavier profiles are opt-in via a workflow_dispatch matrix_profile,
# a /evaluate flag on a PR, or a scheduled cadence day.
#
# Event bodies arrive via env (never inline interpolation) and are only
# regex-matched here, never executed — no command-injection surface.
$matrixProfile = 'default'
$evt = "$env:EVAL_EVENT_NAME"
$evalBody = @("$env:EVAL_COMMENT_BODY", "$env:EVAL_REVIEW_BODY") |
  Where-Object { $_ -match '(^|\s)/evaluate(\s|$)' } | Select-Object -First 1
if ($evt -eq 'workflow_dispatch') {
  # Manual dispatch: an explicit profile wins; anything else (empty
  # input, a PR-gate auto-dispatch, or a whole-repo sweep) falls through
  # to the DEFAULT cross-family models set above.
  $mp = "$env:MATRIX_PROFILE_INPUT"
  if ($mp -and $mp -in @('default','mid','sol','focus','full','newer','fusion','fusion-remaining','haiku-judge-trial')) {
    $matrixProfile = $mp
  }
} elseif ($evalBody) {
  # PR gate: the DEFAULT models run on every authorized /evaluate. Flags
  # opt into heavier coverage: --mid (cheap models), --sol (Sol alone),
  # --focus (Sol and Terra), --newer (frontier), or --full (the expensive
  # super-set). Warn when --full is used so it stays rare.
  # Anchor each flag on token boundaries ((?:^|\s) before, (?=\s|$)
  # after) so a malformed near-miss like --fuller, --focused, or
  # --midnight does NOT silently select an expensive profile — it falls
  # through to the default. \s boundaries also match newlines, so a flag
  # anywhere in a multi-line review body is still recognized.
  if ($evalBody -match '(?:^|\s)--full(?:-matrix)?(?=\s|$)') {
    $matrixProfile = 'full'
    Write-Host "::warning::/evaluate --full requested: runs defaults + haiku + mai + gpt-5.3-codex. This is expensive — exercise sparingly."
  }
  elseif ($evalBody -match '(?:^|\s)--newer(?=\s|$)') { $matrixProfile = 'newer' }
  elseif ($evalBody -match '(?:^|\s)--focus(?=\s|$)') { $matrixProfile = 'focus' }
  elseif ($evalBody -match '(?:^|\s)--sol(?=\s|$)') { $matrixProfile = 'sol' }
  elseif ($evalBody -match '(?:^|\s)--mid(?=\s|$)') { $matrixProfile = 'mid' }
  else { $matrixProfile = 'default' }
} elseif ($evt -in @('pull_request','pull_request_target')) {
  # Same-repo / fork PR events. The heavy evaluation only runs once a
  # maintainer authorizes it through the gate, but when it does the PR
  # gate defaults to the DEFAULT models (cross-family).
  $matrixProfile = 'default'
} elseif ($evt -eq 'schedule') {
  # Deterministic weekly cadence, keyed off the exact cron string that
  # triggered this run (github.event.schedule). Reading the triggering
  # cron — not the wall clock — means a re-run of a scheduled run always
  # resolves the SAME profile it did originally (the old Get-Date logic
  # picked a different profile when re-run on another day).
  #
  #   Mon/Wed/Fri -> default  (the 2 default models; the daily floor)
  #   Tue/Sat     -> mid      (cheap models, lower-cadence signal)
  #   Thu         -> focus    (gpt-6.1-sol and gpt-6.1-terra)
  #   Sun         -> newer    (frontier models alone; no defaults)
  #
  # Heavy tiers (focus, newer) deliberately REPLACE the defaults on their
  # day rather than co-run them, to cap spend on the expensive models.
  $sched = "$env:EVAL_SCHEDULE"
  switch ($sched) {
    '0 7 * * 1,3,5' { $matrixProfile = 'default' }
    '0 7 * * 2,6'   { $matrixProfile = 'mid' }
    '0 7 * * 4'     { $matrixProfile = 'focus' }
    '0 7 * * 0'     { $matrixProfile = 'newer' }
    default         { $matrixProfile = 'default' }
  }
}

if ($matrixProfile -in @('fusion', 'fusion-remaining')) {
  if ($matrixProfile -eq 'fusion-remaining') {
    if ("$env:INPUT_PLUGIN") { throw "fusion-remaining requires an empty plugin input" }
    $entries = @($entries | Where-Object { $_.plugin -notin @('dotnet', 'dotnet-msbuild', 'dotnet-test') })
    Write-Host "Fusion remaining scope excludes dotnet, dotnet-msbuild, and dotnet-test"
  }
  $matrixProfile = 'fusion'
  $unsupported = @($entries | Where-Object { $_.target_kind -ne 'skill' })
  if ($unsupported.Count -gt 0) {
    Write-Host "::warning::Fusion supports the Vally skill lane only; excluding $($unsupported.Count) native agent/workflow entries: $($unsupported.name -join ', ')"
  }
  $entries = @($entries | Where-Object { $_.target_kind -eq 'skill' })
  $plugins = @($entries | ForEach-Object { $_.plugin } | Sort-Object -Unique)
}

if ($matrixProfile -in @('default','mid','sol','focus','full','newer','fusion')) {
  # §10.2 model tiers. Cost-optimized cadence: the DEFAULT models
  # ({claude-sonnet-5.5, gpt-6-luna}) carry every PR and every scheduled day that
  # no heavier tier occupies. The cheap MID models run at a lower cadence
  # for periodic signal. The FOCUS and frontier NEWER tiers run
  # once a week and DO NOT co-run the defaults (they replace them that
  # day). FULL is the opt-in PR super-set (defaults + mid); it is
  # expensive and deliberately under-advertised — use sparingly.
  $profileModels = @{
    'default' = @('claude-sonnet-5.5', 'gpt-6-luna')
    'mid'     = @('claude-haiku-4.5', 'mai-code-2-flash', 'gpt-5.3-codex')
    'sol'     = @('gpt-6.1-sol')
    'focus'   = @('gpt-6.1-sol', 'gpt-6.1-terra')
    'full'    = @('claude-sonnet-5.5', 'gpt-6-luna', 'claude-haiku-4.5', 'mai-code-2-flash', 'gpt-5.3-codex')
    'newer'   = @('gpt-6-astra', 'claude-opus-5.5')
    'fusion'  = @('auto')
  }
  # §10.5 judge routing. Primary = cross-family (never the same model, and
  # a different family in every case here).
  #   - Non-GPT executor legs (Claude/MAI) are judged by gpt-6.1-terra.
  #   - GPT executor legs are judged by claude-haiku-4.5.
  #   - auto (Fusion High) routes to GPT and Claude models, including
  #     gpt-6.1-terra but not claude-haiku-4.5, so Haiku judges it.
  $judgeRoutes = @{
    'auto'                    = @{ judge = 'claude-haiku-4.5' }
    'gpt-6-luna'              = @{ judge = 'claude-haiku-4.5' }
    'claude-haiku-4.5'        = @{ judge = 'gpt-6.1-terra' }
    'mai-code-2-flash'        = @{ judge = 'gpt-6.1-terra' }
    'gpt-5.3-codex'           = @{ judge = 'claude-haiku-4.5' }
    'gpt-6.1-sol'             = @{ judge = 'claude-haiku-4.5' }
    'gpt-6.1-terra'           = @{ judge = 'claude-haiku-4.5' }
    'gpt-6-astra'             = @{ judge = 'claude-haiku-4.5' }
    'claude-sonnet-5.5'       = @{ judge = 'gpt-6.1-terra' }
    'claude-opus-5.5'         = @{ judge = 'gpt-6.1-terra' }
    'gemini-4-neon'           = @{ judge = 'gpt-6.1-terra' }
  }
  $models = $profileModels[$matrixProfile]
  # The scheduled model changes leave existing explicit PR and manual profiles intact.
  if ($evt -eq 'schedule' -and $matrixProfile -eq 'default') {
    $models = @($models) + @('auto')
  } elseif ($evt -eq 'schedule' -and $matrixProfile -eq 'newer') {
    $models = @('claude-opus-5.5', 'gemini-4-neon')
  }
  $expanded = @()
  $skippedFusion = @()
  foreach ($e in $entries) {
    foreach ($m in $models) {
      # Fusion runs only through the Vally skill lane (SDK autoTier routing).
      if ($m -eq 'auto' -and $e.target_kind -and $e.target_kind -ne 'skill') {
        $skippedFusion += $e.name
        continue
      }
      $route = $judgeRoutes[$m]
      if (-not $route) { throw "No judge route defined for model '$m'" }
      $entry = @{
        name        = "$($e.name)--$m"
        plugin      = $e.plugin
        target_kind = if ($e.target_kind) { $e.target_kind } else { "skill" }
        skills_path = $e.skills_path
        agents_path = $e.agents_path
        package_path = $e.package_path
        eval_path   = $e.eval_path
        model       = $m
        judge       = $route.judge
      }
      if ($e.ContainsKey("canary_stimuli")) {
        $entry.canary_stimuli = $e.canary_stimuli
      }
      $expanded += $entry
    }
  }
  $entries = $expanded
  if ($skippedFusion.Count -gt 0) {
    Write-Host "Fusion (auto) supports the Vally skill lane only; skipped it for $($skippedFusion.Count) native agent/workflow entries: $($skippedFusion -join ', ')"
  }
  Write-Host "Cross-family profile '$matrixProfile': expanded to $($entries.Count) entries across $($models.Count) model(s)"
}

# Validate every entry against a strict allowlist before it enters
# the matrix consumed by the vally evaluation. A lone-dot
# component ('.') matches the charset and holds no '..', but it is a
# path-normalization token, so reject it for names and path segments.
$namePattern = '\A[A-Za-z0-9._-]+\z'
$pathPattern = '\Aplugins/[A-Za-z0-9._-]+/skills(/[A-Za-z0-9._-]+)?\z'
$agentPathPattern = '\Aplugins/[A-Za-z0-9._-]+/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+\.agent\.md\z'
$evalPathPattern = '\Atests/[A-Za-z0-9._-]+/(?:[A-Za-z0-9._-]+/)+eval\.yaml\z'
foreach ($e in $entries) {
  if ("$($e.plugin)" -notmatch $namePattern -or "$($e.plugin)" -match '\.\.' -or "$($e.plugin)" -eq '.') {
    throw "Refusing unsafe matrix entry: plugin '$($e.plugin)' must match $namePattern, not be '.', and not contain '..'"
  }
  if ("$($e.name)" -notmatch $namePattern -or "$($e.name)" -match '\.\.' -or "$($e.name)" -eq '.') {
    throw "Refusing unsafe matrix entry: name '$($e.name)' must match $namePattern, not be '.', and not contain '..'"
  }
  if ("$($e.target_kind)" -notin @('skill', 'agent', 'workflow')) {
    throw "Refusing unsafe matrix entry: target_kind '$($e.target_kind)' must be 'skill', 'agent', or 'workflow'"
  }
  # Model and judge flow into CLI args in the runner, so hold them to the
  # same strict allowlist as names.
  foreach ($mk in @('model', 'judge')) {
    $mv = "$($e[$mk])"
    if ($mv -ne '' -and ($mv -notmatch $namePattern -or $mv -match '\.\.' -or $mv -eq '.')) {
      throw "Refusing unsafe matrix entry: $mk '$mv' for entry '$($e.name)' must match $namePattern, not be '.', and not contain '..'"
    }
  }
  # skills_path is a space-separated list of one or more path segments.
  # An empty or whitespace-only value must hard-fail: it is later used
  # to build CLI arguments, so a blank entry is a configuration error,
  # not a no-op. Filter on the trimmed value so whitespace-only
  # segments count as empty (matching the bash validation step).
  $spSegments = @("$($e.skills_path)" -split ' ' | Where-Object { $_.Trim() })
  # Each segment must also belong to THIS entry's plugin: $pathPattern
  # only checks the generic shape, so bind the prefix to $e.plugin via
  # ordinal string comparison. This blocks a mismatched entry such as
  # plugin=foo + skills_path=plugins/bar/skills, which downstream steps
  # assume shares the entry's plugin prefix.
  $skillsPrefix = "plugins/$($e.plugin)/skills"
  foreach ($sp in $spSegments) {
    if ($sp -notmatch $pathPattern -or $sp -match '\.\.') {
      throw "Refusing unsafe matrix entry: skills_path segment '$sp' must match $pathPattern and not contain '..'"
    }
    # Reject a lone-dot path component ('plugins/./skills' or '.../skills/.').
    if ($sp -match '/\./' -or $sp -match '/\.$') {
      throw "Refusing unsafe matrix entry: skills_path segment '$sp' contains a '.' path component"
    }
    if ($sp -cne $skillsPrefix -and -not $sp.StartsWith("$skillsPrefix/", [System.StringComparison]::Ordinal)) {
      throw "Refusing unsafe matrix entry: skills_path segment '$sp' does not belong to plugin '$($e.plugin)'"
    }
  }
  $agentSegments = @("$($e.agents_path)" -split ' ' | Where-Object { $_.Trim() })
  foreach ($ap in $agentSegments) {
    if ($ap -notmatch $agentPathPattern -or $ap -match '\.\.') {
      throw "Refusing unsafe matrix entry: agents_path segment '$ap' must match $agentPathPattern and not contain '..'"
    }
    if (-not $ap.StartsWith("plugins/$($e.plugin)/", [System.StringComparison]::Ordinal)) {
      throw "Refusing unsafe matrix entry: agents_path segment '$ap' does not belong to plugin '$($e.plugin)'"
    }
  }
  $evalPath = "$($e.eval_path)"
  if ($evalPath -and ($evalPath -notmatch $evalPathPattern -or $evalPath -match '\.\.')) {
    throw "Refusing unsafe matrix entry: eval_path '$evalPath' must match $evalPathPattern and not contain '..'"
  }
  if ($evalPath -and -not $evalPath.StartsWith("tests/$($e.plugin)/", [System.StringComparison]::Ordinal)) {
    throw "Refusing unsafe matrix entry: eval_path '$evalPath' does not belong to plugin '$($e.plugin)'"
  }
  if ($e.target_kind -eq 'skill' -and $spSegments.Count -eq 0) {
    throw "Refusing unsafe matrix entry: skill target '$($e.name)' has no skills_path"
  }
  if ($e.target_kind -eq 'agent' -and $agentSegments.Count -eq 0) {
    throw "Refusing unsafe matrix entry: agent target '$($e.name)' has no agents_path"
  }
  if ($e.target_kind -eq 'agent' -and -not $evalPath) {
    throw "Refusing unsafe matrix entry: agent target '$($e.name)' has no eval_path"
  }
  if ($e.target_kind -eq 'workflow') {
    $packagePath = "$($e.package_path)"
    if ($e.plugin -ne "agentic-workflows" -or
        $packagePath -notmatch '\Aagentic-workflows/([A-Za-z0-9_-]+)/aw\.yml\z') {
      throw "Invalid workflow package path '$packagePath'"
    }
    $packageName = $Matches[1]
    $expectedName = "agentic-workflows--$packageName"
    if ($e.model) { $expectedName += "--$($e.model)" }
    if ($evalPath -cne "tests/agentic-workflows/$packageName/eval.yaml" -or
        $e.name -cne $expectedName -or
        $spSegments.Count -ne 0 -or $agentSegments.Count -ne 0) {
      throw "Workflow matrix identity does not match package '$packageName'"
    }
  }
}

# Output entries for evaluate matrix
if (-not $entries -or $entries.Count -eq 0) {
  Write-Host "No entries to evaluate"
  echo "entries=[]" >> $env:GITHUB_OUTPUT
  echo "has_entries=false" >> $env:GITHUB_OUTPUT
} else {
  $json = $entries | ConvertTo-Json -Compress -AsArray
  Write-Host "Entries to evaluate: $json"
  echo "entries=$json" >> $env:GITHUB_OUTPUT
  echo "has_entries=true" >> $env:GITHUB_OUTPUT
}

# Output plugins for publish jobs
if (-not $plugins -or $plugins.Count -eq 0) {
  echo "plugins=[]" >> $env:GITHUB_OUTPUT
  echo "has_plugins=false" >> $env:GITHUB_OUTPUT
} else {
  $cjson = $plugins | ConvertTo-Json -Compress -AsArray
  echo "plugins=$cjson" >> $env:GITHUB_OUTPUT
  echo "has_plugins=true" >> $env:GITHUB_OUTPUT
}
