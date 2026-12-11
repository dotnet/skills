using System.IO;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;

namespace Contoso.Build.Tasks
{
    /// <summary>
    /// Shared logic for tasks that fill a template file and write the result.
    /// </summary>
    public abstract class StampTaskBase : Task
    {
        [Required]
        public string TemplateFile { get; set; }

        [Required]
        public string OutputFile { get; set; }

        protected abstract string Fill(string template);

        public override bool Execute()
        {
            if (!File.Exists(TemplateFile))
            {
                Log.LogError("Template '{0}' was not found.", TemplateFile);
                return false;
            }

            string text = Fill(File.ReadAllText(TemplateFile));
            File.WriteAllText(OutputFile, text);
            return true;
        }
    }
}
