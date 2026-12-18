using System.Diagnostics;
using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Gets the current repository's abbreviated Git revision and writes it to a file.
    /// </summary>
    public class GetGitRevision : Task
    {
        [Required]
        public string RevisionFile { get; set; }

        [Output]
        public string Revision { get; set; }

        public override bool Execute()
        {
            var startInfo = new ProcessStartInfo("git", "rev-parse --short HEAD")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };

            using Process process = Process.Start(startInfo);
            var stdoutTask = process.StandardOutput.ReadToEndAsync();
            var stderrTask = process.StandardError.ReadToEndAsync();
            process.WaitForExit();
            string stdout = stdoutTask.GetAwaiter().GetResult();
            string stderr = stderrTask.GetAwaiter().GetResult();

            if (process.ExitCode != 0)
            {
                Log.LogError("git rev-parse failed with exit code {0}: {1}", process.ExitCode, stderr);
                return false;
            }

            Revision = stdout.Trim();
            var revisionFile = Path.GetFullPath(RevisionFile);
            Directory.CreateDirectory(Path.GetDirectoryName(revisionFile));
            File.WriteAllText(revisionFile, Revision);
            return true;
        }
    }
}
