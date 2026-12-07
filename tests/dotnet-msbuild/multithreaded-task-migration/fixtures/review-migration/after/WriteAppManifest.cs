using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Writes an application manifest into the output directory.
    /// </summary>
    [MSBuildMultiThreadableTask]
    public class WriteAppManifest : Task, IMultiThreadableTask
    {
        public TaskEnvironment TaskEnvironment { get; set; } = TaskEnvironment.Fallback;

        [Required]
        public string OutputDirectory { get; set; }

        [Required]
        public string ApplicationName { get; set; }

        public string IconFile { get; set; }

        [Output]
        public string ManifestPath { get; set; }

        public override bool Execute()
        {
            string iconPath = IconFile;
            if (!string.IsNullOrEmpty(iconPath))
            {
                iconPath = TaskEnvironment.GetAbsolutePath(iconPath);
            }

            if (!string.IsNullOrEmpty(iconPath) && !File.Exists(iconPath))
            {
                Log.LogError("Icon file '{0}' was not found.", IconFile);
                return false;
            }

            AbsolutePath manifest = TaskEnvironment.GetAbsolutePath(Path.Combine(OutputDirectory, ApplicationName + ".manifest"));
            Directory.CreateDirectory(Path.GetDirectoryName(manifest));
            File.WriteAllText(manifest, $"<assembly name=\"{ApplicationName}\" icon=\"{IconFile}\" />");

            ManifestPath = manifest;
            Log.LogMessage(MessageImportance.Normal, "Wrote manifest '{0}'.", manifest);
            return true;
        }
    }
}
