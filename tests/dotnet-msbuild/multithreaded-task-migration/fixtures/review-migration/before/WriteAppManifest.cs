using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Writes an application manifest into the output directory.
    /// </summary>
    public class WriteAppManifest : Task
    {
        [Required]
        public string OutputDirectory { get; set; }

        [Required]
        public string ApplicationName { get; set; }

        public string IconFile { get; set; }

        [Output]
        public string ManifestPath { get; set; }

        public override bool Execute()
        {
            if (!string.IsNullOrEmpty(IconFile) && !File.Exists(IconFile))
            {
                Log.LogError("Icon file '{0}' was not found.", IconFile);
                return false;
            }

            string manifest = Path.Combine(OutputDirectory, ApplicationName + ".manifest");
            Directory.CreateDirectory(Path.GetDirectoryName(manifest));
            File.WriteAllText(manifest, $"<assembly name=\"{ApplicationName}\" icon=\"{IconFile}\" />");

            ManifestPath = manifest;
            Log.LogMessage(MessageImportance.Normal, "Wrote manifest '{0}'.", manifest);
            return true;
        }
    }
}
