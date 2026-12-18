using Microsoft.Build.Framework;

namespace Contoso.Build.Tasks
{
    public class StampVersion : StampTaskBase
    {
        [Required]
        public string Version { get; set; }

        protected override string Fill(string template) => template.Replace("$VERSION$", Version);
    }
}
